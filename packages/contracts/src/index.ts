import { z } from "zod";

export const APP_NAME = "llm";

export const RequirementSchema = z.object({
  action: z.string(),
  constraints: z.array(z.string()),
  entities: z.array(z.string()),
});

export const RequirementResultSchema = z.object({
  requirements: z.array(RequirementSchema),
});

export type RequirementResult = z.infer<typeof RequirementResultSchema>;
