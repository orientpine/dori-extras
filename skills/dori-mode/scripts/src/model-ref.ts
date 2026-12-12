const THINKING = /^(.*):(off|minimal|low|medium|high|xhigh|max)$/;
export const splitModel = (model: string): { readonly base: string; readonly thinking?: string } => {
  const m = THINKING.exec(model);
  return m?.[1] && m[2] ? { base: m[1], thinking: m[2] } : { base: model };
};

export class ModelTemplateError extends Error {}

// An argv template with its {model} left out, for a start with no model chosen (owner 2026-12-09: omo's own settings pick
// the model then): an argument that is exactly {model} goes, with the option before it when that is a model option
// ("--model {model}", "-m {model}"; any other flag before it stays), and one that is exactly "--<option>={model}" goes alone. A {model} inside any other argument ("sh -c 'omo --model {model} ...'") cannot
// be left out without changing what runs, so the template is refused.
export const withoutModel = (template: readonly string[]): string[] => {
  const out: string[] = [];
  for (const a of template) {
    if (a === "{model}") {
      if (out.at(-1) === "--model" || out.at(-1) === "-m") out.pop();
    } else if (/^--?[^=\s]+=\{model\}$/.test(a)) continue;
    else if (a.includes("{model}")) throw new ModelTemplateError(`AGENT_COMMAND_MODEL_EMBEDDED agentCommand argument "${a}" holds {model} inside it, so with no model chosen it cannot be left out; make {model} an argument of its own ("--model", "{model}"), or set defaultModel`);
    else out.push(a);
  }
  return out;
};
