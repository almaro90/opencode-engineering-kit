export const defaults = { orchestrator: "openai/gpt-5.6-sol", developer: "openai/gpt-5.6-terra", reviewer: "openai/gpt-5.6-sol" };
export const variantDefaults = { orchestrator: "high", developer: "high", reviewer: "high" };
const modelPattern = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/i;
const variantPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const placeholder = /\{\{[^}]+\}\}/g;

export function validModel(model) { return typeof model === "string" && modelPattern.test(model); }
export function validVariant(variant) { return typeof variant === "string" && variantPattern.test(variant); }
export function renderAgentTemplate(template, role, model, variant = variantDefaults[role]) {
  const modelPlaceholder = `{{MODEL_${role.toUpperCase()}}}`; const variantPlaceholder = `{{VARIANT_${role.toUpperCase()}}}`;
  const found = typeof template === "string" ? template.match(placeholder) : undefined;
  if (!validModel(model) || !validVariant(variant) || found?.length !== 2 || found.filter(value => value === modelPlaceholder).length !== 1 || found.filter(value => value === variantPlaceholder).length !== 1) throw new Error("Invalid agent template");
  const rendered = template.replace(modelPlaceholder, model).replace(variantPlaceholder, variant);
  if (rendered.match(placeholder) || /\{\{|\}\}/.test(rendered)) throw new Error("Invalid agent template"); return rendered;
}
