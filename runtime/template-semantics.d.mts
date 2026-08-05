export type Role = "orchestrator" | "developer" | "reviewer";
export type ModelDefaults = Record<Role, string>;
export type VariantDefaults = Record<Role, string>;
export const defaults: ModelDefaults;
export const variantDefaults: VariantDefaults;
export function validModel(model: string): boolean;
export function validVariant(variant: string): boolean;
export function renderAgentTemplate(template: string, role: Role, model: string, variant?: string): string;
