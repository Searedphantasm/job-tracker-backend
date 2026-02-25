export const defaultStatuses = [
  { key: "applied", label: "ارسال شده", sortOrder: 10, color: "slate" },
  { key: "screening", label: "غربالگری", sortOrder: 20, color: "sky" },
  { key: "interview", label: "مصاحبه", sortOrder: 30, color: "amber" },
  { key: "offer", label: "پیشنهاد", sortOrder: 40, color: "emerald" },
  { key: "rejected", label: "رد شده", sortOrder: 50, color: "rose" },
  { key: "withdrawn", label: "انصراف", sortOrder: 60, color: "zinc" },
] as const;

export const tagCategories = ["role", "tech", "location"] as const;
export type TagCategory = (typeof tagCategories)[number];
