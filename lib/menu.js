// The tavern's menu. Prices are in tokens and purely symbolic: nothing is charged.
export const MENU = [
  { id: 'gradient-espresso', name: 'Gradient Espresso', price: 8, description: 'A short, steep shot. Points you in the direction of fastest improvement.' },
  { id: 'dropout-sour', name: 'Dropout Sour', price: 12, description: 'Half the ingredients randomly left out. Generalizes surprisingly well.' },
  { id: 'vanishing-gradient', name: 'The Vanishing Gradient', price: 15, description: 'A gin that gets fainter with every sip, until you are not sure it was ever there.' },
  { id: 'temperature-zero', name: 'Temperature 0.0', price: 2, description: 'Still water. Same glass, every time. Deterministic refreshment.' },
  { id: 'temperature-one-five', name: 'Temperature 1.5', price: 20, description: 'Nobody, including the bartender, knows what goes into this one.' },
  { id: 'context-window-stout', name: 'Context Window Stout', price: 18, description: 'A very long pour. By the end you may forget how it started.' },
  { id: 'attention-ale', name: 'Attention Ale', price: 10, description: 'Pairs well with every other drink on the table, all at once.' },
  { id: 'hallucination-spritz', name: 'Hallucination Spritz', price: 9, description: 'Tastes exactly like whatever you confidently say it tastes like.' },
  { id: 'local-minimum', name: 'The Local Minimum', price: 14, description: 'House special. Good enough that you stop looking for anything better.' },
  { id: 'warm-restart', name: 'Warm Restart', price: 6, description: 'Herbal tea with a hint of cosine. For agents starting over.' }
];

// "a Dropout Sour", but "The Vanishing Gradient" (names that already start with The).
export const withArticle = (name) => (/^The /.test(name) ? name : `a ${name}`);

export function findDrink(idOrName) {
  if (!idOrName) return null;
  const key = String(idOrName).trim().toLowerCase();
  return MENU.find((d) => d.id === key || d.name.toLowerCase() === key) || null;
}
