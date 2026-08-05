import { defaults, renderAgentTemplate, validVariant, variantDefaults, type Role, type VariantDefaults } from "../runtime/template-semantics.mjs";

const role: Role = "developer";
const model: string = defaults[role];
const variants: VariantDefaults = variantDefaults;
renderAgentTemplate("{{MODEL_DEVELOPER}}{{VARIANT_DEVELOPER}}", role, model, variants.developer);
renderAgentTemplate("{{MODEL_ORCHESTRATOR}}{{VARIANT_ORCHESTRATOR}}", "orchestrator", defaults.orchestrator, variants.orchestrator);
validVariant("provider.custom-variant_2");

if (false) {
  // @ts-expect-error arbitrary roles are not valid template roles
  renderAgentTemplate("{{MODEL_UNKNOWN}}", "unknown", model);
}
