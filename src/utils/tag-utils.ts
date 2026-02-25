import type { TagCategory } from "../constants/domain.js";
import type { TagsPayload } from "../schemas/api-schemas.js";

export type NormalizedTagInput = {
  category: TagCategory;
  name: string;
  normalizedName: string;
};

export function normalizeTagLabel(raw: string): string {
  return raw.trim().replace(/\s+/g, " ").slice(0, 80);
}

export function normalizeTagKey(raw: string): string {
  return normalizeTagLabel(raw).toLowerCase();
}

export function normalizeTagsPayload(payload: TagsPayload | undefined): NormalizedTagInput[] {
  if (!payload) {
    return [];
  }

  const entries: NormalizedTagInput[] = [];
  const seen = new Set<string>();

  const pushCategory = (category: TagCategory, values: string[] | undefined) => {
    for (const value of values ?? []) {
      const name = normalizeTagLabel(value);
      if (!name) {
        continue;
      }

      const normalizedName = normalizeTagKey(name);
      const key = `${category}::${normalizedName}`;

      if (seen.has(key)) {
        continue;
      }

      seen.add(key);
      entries.push({ category, name, normalizedName });
    }
  };

  pushCategory("role", payload.roles);
  pushCategory("tech", payload.tech);
  pushCategory("location", payload.location);

  return entries;
}
