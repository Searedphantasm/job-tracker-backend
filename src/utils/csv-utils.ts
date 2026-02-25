export type CsvColumn<Row extends Record<string, unknown>> = {
  key: keyof Row;
  header: string;
};

export function toCsv<Row extends Record<string, unknown>>(
  columns: CsvColumn<Row>[],
  rows: Row[],
): string {
  const header = columns.map((column) => escapeCsvValue(column.header)).join(",");
  const body = rows.map((row) => {
    return columns
      .map((column) => {
        const value = row[column.key];

        if (value === null || value === undefined) {
          return "";
        }

        if (typeof value === "string") {
          return escapeCsvValue(value);
        }

        return escapeCsvValue(JSON.stringify(value));
      })
      .join(",");
  });

  return [header, ...body].join("\n");
}

export function parseCsv(csvText: string): { headers: string[]; rows: string[][] } {
  const rows = parseCsvRows(csvText);

  if (rows.length === 0) {
    return { headers: [], rows: [] };
  }

  const headers = rows[0].map((value) => value.trim());
  const body = rows.slice(1).filter((row) => row.some((cell) => cell.trim() !== ""));

  return { headers, rows: body };
}

export function parseCsvObjects(csvText: string): Array<Record<string, string>> {
  const parsed = parseCsv(csvText);
  const objects: Array<Record<string, string>> = [];

  for (const row of parsed.rows) {
    const record: Record<string, string> = {};

    for (let index = 0; index < parsed.headers.length; index += 1) {
      record[parsed.headers[index]] = row[index] ?? "";
    }

    objects.push(record);
  }

  return objects;
}

function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentCell = "";
  let inQuotes = false;

  const pushCell = () => {
    currentRow.push(currentCell);
    currentCell = "";
  };

  const pushRow = () => {
    pushCell();
    rows.push(currentRow);
    currentRow = [];
  };

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];

    if (char === '"') {
      if (inQuotes && next === '"') {
        currentCell += '"';
        index += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }

    if (!inQuotes && char === ",") {
      pushCell();
      continue;
    }

    if (!inQuotes && (char === "\n" || char === "\r")) {
      if (char === "\r" && next === "\n") {
        index += 1;
      }
      pushRow();
      continue;
    }

    currentCell += char;
  }

  if (currentCell !== "" || currentRow.length > 0) {
    pushRow();
  }

  return rows;
}

function escapeCsvValue(raw: string): string {
  const value = raw ?? "";

  if (!/[",\n\r]/.test(value)) {
    return value;
  }

  return `"${value.replace(/"/g, '""')}"`;
}
