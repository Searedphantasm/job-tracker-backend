import { z } from "zod";

import { tagCategories } from "../constants/domain.js";

export const tagCategorySchema = z.enum(tagCategories);

export const listApplicationsQuerySchema = z.object({
  q: z.string().optional().default(""),
  status: z.string().optional().default(""),
  companyId: z.string().uuid().optional(),
  channel: z.string().optional().default(""),
  archived: z.enum(["active", "archived", "all"]).optional().default("active"),
  updatedWithinDays: z
    .string()
    .regex(/^\d+$/)
    .optional(),
  limit: z
    .string()
    .regex(/^\d+$/)
    .optional(),
});

export const listApplicationsPageQuerySchema = listApplicationsQuerySchema.extend({
  page: z
    .string()
    .regex(/^\d+$/)
    .optional()
    .default("1"),
  limit: z
    .string()
    .regex(/^\d+$/)
    .optional()
    .default("20"),
});

export const companyPayloadSchema = z.object({
  id: z.string().uuid().optional(),
  name: z.string().min(1).max(220).optional(),
  privateNotes: z.string().max(8000).optional(),
  websiteUrl: z.string().max(1000).optional(),
  extra: z.record(z.string(), z.unknown()).optional(),
});

export const resumePayloadSchema = z.object({
  id: z.string().uuid().optional(),
  name: z.string().min(1).max(220).optional(),
  versionLabel: z.string().max(120).optional(),
  strategy: z.string().max(220).optional(),
  targetRoles: z.array(z.string().min(1).max(100)).max(24).optional(),
  tags: z.array(z.string().min(1).max(100)).max(32).optional(),
  notes: z.string().max(8000).optional(),
  storagePath: z.string().max(1000).optional(),
  isDefault: z.boolean().optional(),
  archived: z.boolean().optional(),
  confirmOverwrite: z.boolean().optional(),
  extra: z.record(z.string(), z.unknown()).optional(),
});

export const postingPayloadSchema = z.object({
  id: z.string().uuid().optional(),
  url: z.string().max(1200).optional(),
  text: z.string().max(120000).optional(),
  extra: z.record(z.string(), z.unknown()).optional(),
});

export const tagsPayloadSchema = z.object({
  roles: z.array(z.string().min(1).max(80)).max(40).optional(),
  tech: z.array(z.string().min(1).max(80)).max(80).optional(),
  location: z.array(z.string().min(1).max(80)).max(40).optional(),
});

export const applicationPayloadSchema = z.object({
  title: z.string().min(1).max(240),
  status: z.string().min(1).max(80),
  channel: z.string().max(100).optional(),
  appliedAt: z.string().optional(),
  followUpAt: z.string().optional(),
  firstReplyAt: z.string().optional(),
  notes: z.string().max(8000).optional(),
  tags: tagsPayloadSchema.optional(),
  company: companyPayloadSchema,
  resume: resumePayloadSchema.optional(),
  posting: postingPayloadSchema.optional(),
  extra: z.record(z.string(), z.unknown()).optional(),
});

export const patchApplicationPayloadSchema = z.object({
  title: z.string().min(1).max(240).optional(),
  status: z.string().min(1).max(80).optional(),
  channel: z.string().max(100).optional(),
  appliedAt: z.string().optional(),
  followUpAt: z.string().optional(),
  firstReplyAt: z.string().optional(),
  tags: tagsPayloadSchema.optional(),
  company: companyPayloadSchema.optional(),
  resume: resumePayloadSchema.nullable().optional(),
  posting: postingPayloadSchema.optional(),
  extra: z.record(z.string(), z.unknown()).optional(),
});

export type CompanyPayload = z.infer<typeof companyPayloadSchema>;
export type ResumePayload = z.infer<typeof resumePayloadSchema>;
export type PostingPayload = z.infer<typeof postingPayloadSchema>;
export type TagsPayload = z.infer<typeof tagsPayloadSchema>;
export type ApplicationPayload = z.infer<typeof applicationPayloadSchema>;
export type PatchApplicationPayload = z.infer<typeof patchApplicationPayloadSchema>;
