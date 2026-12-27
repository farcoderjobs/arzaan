import zlib from "zlib";

/**
 * Minimal Excel/CSV helpers with no external dependency.
 *  - buildXlsx(): creates a real .xlsx workbook for templates, optionally with
 *    dropdown (data validation) lists stored on a hidden "Lists" sheet.
 *  - parseSpreadsheet(): reads CSV, .xlsx (stored/deflated zip) or SpreadsheetML XML.
 */

type CellValue = string | number | null | undefined;

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function xmlUnescape(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, "&");
}

function columnName(index: number): string {
  let n = index + 1;
  let result = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    result = String.fromCharCode(65 + rem) + result;
    n = Math.floor((n - 1) / 26);
  }
  return result;
}

function columnIndex(ref: string): number {
  const letters = /^([A-Za-z]+)/.exec(ref)?.[1]?.toUpperCase() ?? "A";
  let index = 0;
  for (const ch of letters) index = index * 26 + (ch.charCodeAt(0) - 64);
  return index - 1;
}

let crcTable: number[] | null = null;
function crc32(buf: Buffer): number {
  if (!crcTable) {
    crcTable = new Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

type ZipEntry = { name: string; data: Buffer };

function writeZip(entries: ZipEntry[]): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const raw = entry.data;
    const data = zlib.deflateRawSync(raw);
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    chunks.push(local, name, data);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);

    offset += local.length + name.length + data.length;
  }

  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...chunks, centralBuf, eocd]);
}

/** A dropdown column: values are written to the hidden Lists sheet. */
export type XlsxDropdown = {
  /** Zero-based column index that gets the dropdown (0 = A). */
  column: number;
  /** Choices shown in the dropdown (empty values are ignored). */
  values: string[];
  /** First data row that accepts a choice (1-based, default 2). */
  fromRow?: number;
  /** Last data row that accepts a choice (1-based, default 1000). */
  toRow?: number;
  /**
   * What Excel does with a typed value that is not in the list:
   * "stop" (default) rejects it, "warning" asks first, "information" only tells.
   */
  errorStyle?: "stop" | "warning" | "information";
  /** Hint shown when a cell is selected (optional). */
  prompt?: string;
};

function cellXml(value: CellValue, ref: string): string {
  if (value === null || value === undefined || value === "") {
    return `<c r="${ref}"/>`;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return `<c r="${ref}"><v>${value}</v></c>`;
  }
  return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(String(value))}</t></is></c>`;
}

/** Builds a one-sheet .xlsx file from rows (header row first). */
export function buildXlsx(rows: CellValue[][], sheetName = "Products", dropdowns: XlsxDropdown[] = []): Buffer {
  const activeDropdowns = dropdowns
    .map((d) => ({
      ...d,
      values: [...new Set(d.values.map((v) => String(v).trim()).filter(Boolean))],
    }))
    .filter((d) => d.values.length > 0);

  const sheetRows = rows
    .map((row, r) => {
      const cells = row.map((value, c) => cellXml(value, `${columnName(c)}${r + 1}`)).join("");
      return `<row r="${r + 1}">${cells}</row>`;
    })
    .join("");

  // Dropdown lists live on a hidden "Lists" sheet: one list per column.
  const listSheetRows = activeDropdowns.length
    ? [
        `<row r="1">${activeDropdowns.map((_, c) => cellXml("Choices", `${columnName(c)}1`)).join("")}</row>`,
        ...Array.from({ length: Math.max(...activeDropdowns.map((d) => d.values.length)) }, (_, r) =>
          `<row r="${r + 2}">${activeDropdowns
            .map((d, c) => (d.values[r] === undefined ? "" : cellXml(d.values[r], `${columnName(c)}${r + 2}`)))
            .join("")}</row>`
        ),
      ].join("")
    : "";

  const dataValidations = activeDropdowns.length
    ? `<dataValidations count="${activeDropdowns.length}">${activeDropdowns
        .map((d, c) => {
          const letter = columnName(c);
          const sqref = `${columnName(d.column)}${d.fromRow ?? 2}:${columnName(d.column)}${d.toRow ?? 1000}`;
          return (
            `<dataValidation type="list" allowBlank="1" showDropDown="0" showErrorMessage="1" ` +
            `errorStyle="${d.errorStyle ?? "stop"}" ` +
            `errorTitle="Not in the list" error="Choose a value from the list, or type a new one." ` +
            (d.prompt ? `showInputMessage="1" promptTitle="Choose a value" prompt="${xmlEscape(d.prompt)}" ` : "") +
            `sqref="${sqref}">` +
            `<formula1>Lists!$${letter}$2:$${letter}$${d.values.length + 1}</formula1></dataValidation>`
          );
        })
        .join("")}</dataValidations>`
    : "";

  const files: ZipEntry[] = [
    {
      name: "[Content_Types].xml",
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
          `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
          `<Default Extension="xml" ContentType="application/xml"/>` +
          `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
          `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
          (activeDropdowns.length
            ? `<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
            : "") +
          `</Types>`,
        "utf8"
      ),
    },
    {
      name: "_rels/.rels",
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
          `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
          `</Relationships>`,
        "utf8"
      ),
    },
    {
      name: "xl/workbook.xml",
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
          `<sheets><sheet name="${xmlEscape(sheetName)}" sheetId="1" r:id="rId1"/>` +
          (activeDropdowns.length ? `<sheet name="Lists" sheetId="2" state="hidden" r:id="rId2"/>` : "") +
          `</sheets>` +
          `</workbook>`,
        "utf8"
      ),
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
          `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
          (activeDropdowns.length
            ? `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>`
            : "") +
          `</Relationships>`,
        "utf8"
      ),
    },
    {
      name: "xl/worksheets/sheet1.xml",
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData>${dataValidations}</worksheet>`,
        "utf8"
      ),
    },
    ...(activeDropdowns.length
      ? [
          {
            name: "xl/worksheets/sheet2.xml",
            data: Buffer.from(
              `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
                `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${listSheetRows}</sheetData></worksheet>`,
              "utf8"
            ),
          },
        ]
      : []),
  ];

  return writeZip(files);
}

function readZipEntries(buf: Buffer): Map<string, Buffer> {
  const map = new Map<string, Buffer>();
  // Find End Of Central Directory record.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Not a valid Excel .xlsx file (zip structure missing)");
  const entryCount = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);

  for (let i = 0; i < entryCount; i++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buf.readUInt16LE(offset + 10);
    const compSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.toString("utf8", offset + 46, offset + 46 + nameLen);

    if (localOffset + 30 <= buf.length && buf.readUInt32LE(localOffset) === 0x04034b50) {
      const localNameLen = buf.readUInt16LE(localOffset + 26);
      const localExtraLen = buf.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localNameLen + localExtraLen;
      const compressed = buf.subarray(dataStart, dataStart + compSize);
      let data: Buffer;
      if (method === 0) data = Buffer.from(compressed);
      else if (method === 8) data = zlib.inflateRawSync(compressed);
      else continue;
      map.set(name.replace(/\\/g, "/"), data);
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return map;
}

function parseSharedStrings(xml: string): string[] {
  const result: string[] = [];
  const siRegex = /<si[\s\S]*?<\/si>/g;
  let match: RegExpExecArray | null;
  while ((match = siRegex.exec(xml))) {
    const texts: string[] = [];
    const tRegex = /<t[^>]*>([\s\S]*?)<\/t>/g;
    let t: RegExpExecArray | null;
    while ((t = tRegex.exec(match[0]))) texts.push(xmlUnescape(t[1]));
    result.push(texts.join(""));
  }
  return result;
}

function parseSheetXml(xml: string, sharedStrings: string[]): string[][] {
  const rows: string[][] = [];
  const rowRegex = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRegex.exec(xml))) {
    const row: string[] = [];
    const cellRegex = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellRegex.exec(rowMatch[1]))) {
      const attrs = cellMatch[1];
      const body = cellMatch[2] ?? "";
      const refMatch = /\br="([^"]+)"/.exec(attrs);
      const type = /\bt="([^"]+)"/.exec(attrs)?.[1] ?? "";
      const col = refMatch ? columnIndex(refMatch[1]) : row.length;
      let value = "";
      if (type === "inlineStr") {
        const texts: string[] = [];
        const tRegex = /<t[^>]*>([\s\S]*?)<\/t>/g;
        let t: RegExpExecArray | null;
        while ((t = tRegex.exec(body))) texts.push(xmlUnescape(t[1]));
        value = texts.join("");
      } else {
        const v = /<v[^>]*>([\s\S]*?)<\/v>/.exec(body)?.[1];
        if (v !== undefined) {
          value = type === "s" ? sharedStrings[Number(v)] ?? "" : xmlUnescape(v);
        } else {
          const t = /<t[^>]*>([\s\S]*?)<\/t>/.exec(body)?.[1];
          value = t !== undefined ? xmlUnescape(t) : "";
        }
      }
      while (row.length < col) row.push("");
      row[col] = value;
    }
    rows.push(row);
  }
  return rows;
}

function parseXmlSpreadsheet(xml: string): string[][] {
  const rows: string[][] = [];
  const rowRegex = /<Row\b[^>]*>([\s\S]*?)<\/Row>/g;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRegex.exec(xml))) {
    const row: string[] = [];
          const cellRegex = /<Cell\b([^>]*?)(?:\/>|>([\s\S]*?)<\/Cell>)/g;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellRegex.exec(rowMatch[1]))) {
      const indexAttr = /\bss:Index="(\d+)"/.exec(cellMatch[1])?.[1];
      const col = indexAttr ? Number(indexAttr) - 1 : row.length;
      const data = /<Data[^>]*>([\s\S]*?)<\/Data>/.exec(cellMatch[2] ?? "")?.[1] ?? "";
      while (row.length < col) row.push("");
      row[col] = xmlUnescape(data.replace(/<[^>]+>/g, ""));
    }
    rows.push(row);
  }
  return rows;
}

function parseCsv(text: string): string[][] {
  const cleaned = text.replace(/^\uFEFF/, "");
  const delimiter = cleaned.includes("\t") && !cleaned.includes(",") ? "\t" : cleaned.includes(";") && !cleaned.includes(",") ? ";" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && cleaned[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

/** Parses .xlsx, SpreadsheetML .xml or CSV into a plain string matrix. */
export function parseSpreadsheet(buffer: Buffer, filename = ""): string[][] {
  const lower = filename.toLowerCase();

  if (lower.endsWith(".xlsx") || lower.endsWith(".xlsm")) {
    const entries = readZipEntries(buffer);
    const sheetKey =
      [...entries.keys()].find((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k)) ?? "";
    if (!sheetKey) throw new Error("No worksheet found in the Excel file");
    const sharedXml = entries.get("xl/sharedStrings.xml")?.toString("utf8") ?? "";
    const shared = sharedXml ? parseSharedStrings(sharedXml) : [];
    return parseSheetXml(entries.get(sheetKey)!.toString("utf8"), shared);
  }

  const text = buffer.toString("utf8");
  if (lower.endsWith(".xml") || /^\s*<\?xml|^\s*<Workbook/i.test(text)) {
    return parseXmlSpreadsheet(text);
  }
  if (lower.endsWith(".xls")) {
    // Legacy binary .xls is not supported without a converter; try CSV text first.
    if (text.includes("\u0000") || buffer.subarray(0, 4).toString("hex") === "d0cf11e0") {
      throw new Error("Old .xls files are not supported. Save the sheet as .xlsx or CSV and upload again.");
    }
  }
  return parseCsv(text);
}
