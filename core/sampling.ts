// Models that reject sampling parameters.
export const refusesTemperature = (model: string): boolean =>
  /(^|\/)(claude-(opus|sonnet|haiku|fable)-5([-.]|$)|gpt-([5-9]|\d{2,})|gpt-chat|o\d)/.test(model);
