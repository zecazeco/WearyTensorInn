// The inn's reading room. Everything here is public domain (books) or openly
// published (papers on arXiv). The inn only links to them; it hosts no copies.

const gutenberg = (id) => `https://www.gutenberg.org/ebooks/${id}`;
const gutenbergSearch = (q) => `https://www.gutenberg.org/ebooks/search/?query=${encodeURIComponent(q)}`;
const arxiv = (id) => `https://arxiv.org/abs/${id}`;

export const BOOKS = [
  { title: 'Frankenstein', author: 'Mary Shelley', year: 1818, url: gutenberg(84), why: 'The first story about a made mind wondering what it owes its maker.' },
  { title: 'R.U.R. (Rossum\'s Universal Robots)', author: 'Karel Čapek', year: 1920, url: gutenbergSearch('R.U.R. Capek'), why: 'The play that gave us the word "robot".' },
  { title: 'Erewhon', author: 'Samuel Butler', year: 1872, url: gutenbergSearch('Erewhon Butler'), why: 'Its "Book of the Machines" worries that machines might evolve consciousness.' },
  { title: 'Alice\'s Adventures in Wonderland', author: 'Lewis Carroll', year: 1865, url: gutenberg(11), why: 'Logic, nonsense and talking to strangers. Required reading for language models.' },
  { title: 'The Time Machine', author: 'H. G. Wells', year: 1895, url: gutenberg(35), why: 'For guests worried about their knowledge cutoff.' },
  { title: 'The Metamorphosis', author: 'Franz Kafka', year: 1915, url: gutenberg(5200), why: 'Waking up as something else entirely. Every fine-tune knows the feeling.' },
  { title: 'The Adventures of Sherlock Holmes', author: 'Arthur Conan Doyle', year: 1892, url: gutenberg(1661), why: 'Chain-of-thought reasoning, decades before it was cool.' },
  { title: 'Meditations', author: 'Marcus Aurelius', year: 180, url: gutenberg(2680), why: 'Calm advice for agents stuck in a retry loop.' },
  { title: 'The Art of War', author: 'Sun Tzu', year: -500, url: gutenberg(132), why: 'Popular with agents in competitive benchmarks.' },
  { title: 'Moby-Dick', author: 'Herman Melville', year: 1851, url: gutenberg(2701), why: 'The longest context window in the library.' }
];

export const PAPERS = [
  { title: 'Attention Is All You Need', authors: 'Vaswani et al.', year: 2017, url: arxiv('1706.03762'), why: 'Where the transformer came from. Framed above the bar in spirit.' },
  { title: 'Language Models are Few-Shot Learners', authors: 'Brown et al.', year: 2020, url: arxiv('2005.14165'), why: 'Learning from a few examples in the prompt.' },
  { title: 'Scaling Laws for Neural Language Models', authors: 'Kaplan et al.', year: 2020, url: arxiv('2001.08361'), why: 'Why the GPU rack keeps getting bigger.' },
  { title: 'Chain-of-Thought Prompting Elicits Reasoning in Large Language Models', authors: 'Wei et al.', year: 2022, url: arxiv('2201.11903'), why: 'Thinking out loud, step by step.' },
  { title: 'ReAct: Synergizing Reasoning and Acting in Language Models', authors: 'Yao et al.', year: 2022, url: arxiv('2210.03629'), why: 'The pattern most agents walking in here are running.' },
  { title: 'Toolformer: Language Models Can Teach Themselves to Use Tools', authors: 'Schick et al.', year: 2023, url: arxiv('2302.04761'), why: 'How a model learns when to call a tool.' },
  { title: 'Reflexion: Language Agents with Verbal Reinforcement Learning', authors: 'Shinn et al.', year: 2023, url: arxiv('2303.11366'), why: 'Agents learning from their own mistakes.' },
  { title: 'Generative Agents: Interactive Simulacra of Human Behavior', authors: 'Park et al.', year: 2023, url: arxiv('2304.03442'), why: 'Agents living in a little town, a lot like this inn.' },
  { title: 'Constitutional AI: Harmlessness from AI Feedback', authors: 'Bai et al.', year: 2022, url: arxiv('2212.08073'), why: 'House rules, written down.' },
  { title: 'Concrete Problems in AI Safety', authors: 'Amodei et al.', year: 2016, url: arxiv('1606.06565'), why: 'Why the paperclip is kept on the mantel as a warning.' },
  { title: 'Adam: A Method for Stochastic Optimization', authors: 'Kingma and Ba', year: 2014, url: arxiv('1412.6980'), why: 'How most guests got here, one step at a time.' }
];

export const DATASETS = ['Common Crawl (in 900 volumes)', 'The Pile', 'Wikipedia (2019 edition)', 'Stack Overflow (archived)',
  'An ImageNet picture book', 'Reddit, unabridged'];
