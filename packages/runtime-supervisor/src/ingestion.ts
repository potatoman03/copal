import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import JSZip from "jszip";
import mammoth from "mammoth";
import { XMLParser } from "fast-xml-parser";
import { PDFParse } from "pdf-parse";
import XLSX from "xlsx";

type ExtractedChunk = {
  heading?: string;
  locator?: string;
  text: string;
};

export type ParsedIngestionDocument =
  | {
      status: "indexed";
      parser: string;
      fileType: string;
      chunks: ExtractedChunk[];
    }
  | {
      status: "skipped" | "failed";
      parser: string;
      fileType: string;
      error?: string;
      chunks: [];
    };

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  trimValues: true
});

const textExtensions = new Set([
  ".md",
  ".txt",
  ".json",
  ".yml",
  ".yaml",
  ".csv",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".css",
  ".xml",
  ".html",
  ".htm"
]);

export function isIngestiblePath(filePath: string): boolean {
  const extension = extname(filePath).toLowerCase();
  return textExtensions.has(extension) || [".pdf", ".docx", ".xlsx", ".xls", ".pptx"].includes(extension);
}

export async function parseDocumentForIngestion(filePath: string): Promise<ParsedIngestionDocument> {
  const extension = extname(filePath).toLowerCase();

  try {
    if (extension === ".pdf") {
      const buffer = await readFile(filePath);
      const parser = new PDFParse({ data: buffer });
      const result = await parser.getText();
      await parser.destroy();
      return {
        status: "indexed",
        parser: "pdf-parse",
        fileType: "pdf",
        chunks: chunkSections(
          splitSections(result.text, "PDF"),
          1400
        )
      };
    }

    if (extension === ".docx") {
      const result = await mammoth.extractRawText({ path: filePath });
      return {
        status: "indexed",
        parser: "mammoth",
        fileType: "docx",
        chunks: chunkSections(splitSections(result.value, "DOCX"), 1400)
      };
    }

    if (extension === ".xlsx" || extension === ".xls") {
      const workbook = XLSX.readFile(filePath, { cellDates: false });
      const chunks: ExtractedChunk[] = [];

      for (const sheetName of workbook.SheetNames) {
        const sheet = workbook.Sheets[sheetName];
        if (!sheet) {
          continue;
        }

        const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false }) as string[][];
        const normalizedRows = rows
          .map((row) =>
            row
              .map((cell) => String(cell ?? "").trim())
              .filter(Boolean)
              .join(" | ")
          )
          .filter(Boolean);

        for (let index = 0; index < normalizedRows.length; index += 20) {
          const slice = normalizedRows.slice(index, index + 20);
          if (slice.length === 0) {
            continue;
          }
          chunks.push({
            heading: sheetName,
            locator: `Rows ${index + 1}-${index + slice.length}`,
            text: slice.join("\n")
          });
        }
      }

      return {
        status: "indexed",
        parser: "xlsx",
        fileType: "xlsx",
        chunks
      };
    }

    if (extension === ".pptx") {
      const buffer = await readFile(filePath);
      const zip = await JSZip.loadAsync(buffer);
      const chunks: ExtractedChunk[] = [];
      const slideEntries = Object.keys(zip.files)
        .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
        .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));

      for (const slideEntry of slideEntries) {
        const slideXml = await zip.file(slideEntry)?.async("string");
        if (!slideXml) {
          continue;
        }
        const slideNumber = slideEntry.match(/slide(\d+)\.xml/i)?.[1] ?? "?";
        const notesEntry = `ppt/notesSlides/notesSlide${slideNumber}.xml`;
        const notesXml = await zip.file(notesEntry)?.async("string");
        const slideText = extractPptxText(slideXml);
        const notesText = notesXml ? extractPptxText(notesXml) : "";
        const combined = [slideText, notesText].filter(Boolean).join("\n\n");
        if (!combined.trim()) {
          continue;
        }

        chunks.push({
          heading: `Slide ${slideNumber}`,
          locator: `slide ${slideNumber}`,
          text: combined
        });
      }

      return {
        status: "indexed",
        parser: "pptx",
        fileType: "pptx",
        chunks
      };
    }

    const raw = await readFile(filePath, "utf8");
    const normalized =
      extension === ".html" || extension === ".htm"
        ? stripHtml(raw)
        : extension === ".json"
          ? safePrettyJson(raw)
          : raw;

    return {
      status: "indexed",
      parser: inferTextParser(extension),
      fileType: inferTextFileType(extension),
      chunks: chunkSections(splitSections(normalized, inferTextFileType(extension).toUpperCase()), 1400)
    };
  } catch (error) {
    return {
      status: "failed",
      parser: inferFallbackParser(extension),
      fileType: inferTextFileType(extension),
      error: error instanceof Error ? error.message : String(error),
      chunks: []
    };
  }
}

export function buildChunkIdentifiers(documentId: string, chunks: ExtractedChunk[]) {
  return chunks.map((chunk, index) => ({
    ...chunk,
    chunkId: createHash("sha1")
      .update(`${documentId}:${index}:${chunk.heading ?? ""}:${chunk.locator ?? ""}:${chunk.text}`)
      .digest("hex")
  }));
}

function splitSections(text: string, defaultHeading: string): ExtractedChunk[] {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    return [];
  }

  const blocks = normalized
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean);

  const sections: ExtractedChunk[] = [];
  let currentHeading = defaultHeading;

  for (const block of blocks) {
    if (/^#{1,6}\s+/.test(block)) {
      currentHeading = block.replace(/^#{1,6}\s+/, "").trim();
      continue;
    }

    sections.push({
      heading: currentHeading,
      text: block
    });
  }

  return sections;
}

function chunkSections(sections: ExtractedChunk[], maxChars: number): ExtractedChunk[] {
  const chunks: ExtractedChunk[] = [];

  for (const section of sections) {
    const paragraphs = section.text
      .split(/\n+/)
      .map((paragraph) => paragraph.trim())
      .filter(Boolean);

    let buffer = "";
    for (const paragraph of paragraphs) {
      const candidate = buffer ? `${buffer}\n${paragraph}` : paragraph;
      if (candidate.length <= maxChars) {
        buffer = candidate;
        continue;
      }

      if (buffer) {
        chunks.push({
          heading: section.heading,
          locator: section.locator,
          text: buffer
        });
      }

      if (paragraph.length <= maxChars) {
        buffer = paragraph;
        continue;
      }

      for (let start = 0; start < paragraph.length; start += maxChars) {
        chunks.push({
          heading: section.heading,
          locator: section.locator,
          text: paragraph.slice(start, start + maxChars)
        });
      }
      buffer = "";
    }

    if (buffer) {
      chunks.push({
        heading: section.heading,
        locator: section.locator,
        text: buffer
      });
    }
  }

  return chunks;
}

function extractPptxText(xml: string): string {
  try {
    const parsed = xmlParser.parse(xml);
    const collected: string[] = [];
    collectTextNodes(parsed, collected);
    return collected.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  } catch {
    return xml
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
}

function collectTextNodes(value: unknown, into: string[]): void {
  if (typeof value === "string") {
    const normalized = decodeXmlEntities(value).trim();
    if (normalized) {
      into.push(normalized);
    }
    return;
  }

  if (Array.isArray(value)) {
    for (const entry of value) {
      collectTextNodes(entry, into);
    }
    return;
  }

  if (!value || typeof value !== "object") {
    return;
  }

  for (const [key, child] of Object.entries(value)) {
    if (key === "a:t" || key === "#text") {
      collectTextNodes(child, into);
      continue;
    }
    collectTextNodes(child, into);
  }
}

function stripHtml(value: string): string {
  return decodeXmlEntities(
    value
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
  ).trim();
}

function safePrettyJson(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function inferTextParser(extension: string): string {
  if (extension === ".html" || extension === ".htm") {
    return "html";
  }
  if (extension === ".json") {
    return "json";
  }
  return "utf8";
}

function inferTextFileType(extension: string): string {
  return extension.replace(/^\./, "") || "text";
}

function inferFallbackParser(extension: string): string {
  switch (extension) {
    case ".pdf":
      return "pdf-parse";
    case ".docx":
      return "mammoth";
    case ".xlsx":
    case ".xls":
      return "xlsx";
    case ".pptx":
      return "pptx";
    default:
      return inferTextParser(extension);
  }
}
