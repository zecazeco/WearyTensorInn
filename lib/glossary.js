// The menu doubles as a glossary: each drink is named after an idea from machine
// learning, and its page explains that idea in plain words.

export const GLOSSARY = {
  'gradient-espresso': {
    concept: 'Gradient descent',
    oneLine: 'A way to improve a model by repeatedly taking a small step in the direction that reduces its error the fastest.',
    body: [
      'Training a neural network means adjusting millions or billions of numbers, its weights, until the network makes fewer mistakes. A loss function turns "how wrong is the model" into a single number. The gradient is the list of directions that says, for each weight, whether nudging it up or down would make that number go up or down, and how strongly.',
      'Gradient descent simply follows the gradient downhill: compute it, move every weight a little in the direction that lowers the loss, and repeat. The size of each step is the learning rate. Too small and training crawls; too large and the model overshoots the valley and bounces around.',
      'In practice models use stochastic gradient descent: instead of measuring the error on the whole dataset before each step, they estimate it on a small random batch. It is noisier but far faster, and the noise even helps the model avoid getting stuck. Optimizers such as Adam add momentum and per-weight step sizes on top of the same idea.'
    ],
    related: ['local-minimum', 'vanishing-gradient', 'warm-restart']
  },
  'dropout-sour': {
    concept: 'Dropout',
    oneLine: 'A training trick that randomly switches off part of a network at every step, so it cannot rely on any single path.',
    body: [
      'A large network can memorise its training data instead of learning patterns that generalise. This is called overfitting: great scores on examples it has seen, poor ones on new examples.',
      'Dropout fights this by randomly "dropping" a fraction of the neurons, often 10 to 50 percent, at each training step: their outputs are set to zero for that step. Because any neuron might vanish, the network learns redundant, more robust features rather than fragile co-dependencies.',
      'At inference time nothing is dropped, and the outputs are scaled so their size matches what the network saw during training. The technique was popularised by Srivastava, Hinton and colleagues in 2014 and is still a standard tool, including inside many transformer models.'
    ],
    related: ['gradient-espresso', 'attention-ale']
  },
  'vanishing-gradient': {
    concept: 'The vanishing gradient problem',
    oneLine: 'When the learning signal gets weaker and weaker as it travels back through many layers, so the early layers barely learn.',
    body: [
      'Networks learn through backpropagation: the error at the output is passed backwards, layer by layer, to work out how each weight should change. At every layer the signal is multiplied by that layer\'s local derivatives.',
      'If those numbers are mostly smaller than one, multiplying many of them together shrinks the signal towards zero. By the time it reaches the first layers there is almost nothing left, and those layers stop learning. This plagued deep networks and early recurrent networks, which unroll into very long chains over time.',
      'Several ideas tamed it: activation functions such as ReLU that do not squash gradients as much, careful weight initialisation, normalisation layers, gated recurrent units such as LSTMs, and residual connections, which give the gradient a shortcut that skips over layers. The opposite failure, exploding gradients, happens when the numbers are larger than one; gradient clipping keeps it in check.'
    ],
    related: ['gradient-espresso', 'context-window-stout']
  },
  'temperature-zero': {
    concept: 'Temperature 0 and greedy decoding',
    oneLine: 'Setting temperature to zero makes a language model always pick its single most likely next token, so the same prompt gives (nearly) the same answer.',
    body: [
      'A language model does not write a sentence directly. At each step it produces a probability for every possible next token, and a decoding strategy picks one. Temperature is a number that reshapes those probabilities before the pick.',
      'At temperature 0 the choice becomes greedy: the most probable token always wins. Output becomes focused and repeatable, which is useful for extraction, classification, code and tests that compare outputs.',
      'Repeatable is not the same as correct: the most likely continuation can still be wrong. And in real systems small numerical differences between runs or hardware can still change an answer now and then, so temperature 0 is best described as nearly deterministic. Some newer models manage this setting for you rather than exposing it.'
    ],
    related: ['temperature-one-five', 'hallucination-spritz']
  },
  'temperature-one-five': {
    concept: 'High temperature sampling',
    oneLine: 'Raising the temperature flattens the model\'s probabilities, making surprising word choices more likely: more variety, less reliability.',
    body: [
      'Temperature divides the model\'s raw scores before they are turned into probabilities. Values below 1 sharpen the distribution towards the favourite tokens; values above 1 flatten it, giving unlikely tokens a real chance.',
      'A little extra temperature helps with brainstorming, fiction and generating varied examples. Too much and the text drifts: odd word choices pile up, and since each token is conditioned on the previous ones, one strange choice can derail everything after it.',
      'Temperature is often combined with other sampling controls. Top-k keeps only the k most likely tokens; top-p (nucleus sampling) keeps the smallest set of tokens whose probabilities add up to p. These cut off the long tail of nonsense while still allowing variety.'
    ],
    related: ['temperature-zero', 'hallucination-spritz']
  },
  'context-window-stout': {
    concept: 'Context window',
    oneLine: 'The maximum amount of text, measured in tokens, that a model can take into account at once.',
    body: [
      'Language models read text as tokens: pieces of words, roughly three or four characters of English each. The context window is the most tokens a model can consider in one go, counting the instructions, the conversation so far, any documents provided and the answer it is writing.',
      'Anything outside the window simply does not exist for the model. Early chat models had windows of a few thousand tokens; recent ones handle hundreds of thousands or even a million, enough for whole codebases or several books.',
      'A bigger window is not a perfect memory. Models can pay less attention to material buried in the middle of a long context, long inputs cost more and take longer, and agents that run for hours still need strategies to stay inside the limit: summarising old turns, clearing stale tool results, or saving notes to an external memory and reading them back later.'
    ],
    related: ['attention-ale', 'vanishing-gradient']
  },
  'attention-ale': {
    concept: 'Attention',
    oneLine: 'The mechanism that lets every token in a transformer look at every other token and decide which ones matter for it.',
    body: [
      'In a sentence like "the cat sat on the mat because it was tired", understanding "it" requires looking back at "cat". Attention gives a model a learned way to do that. For each token it computes a query; every token also has a key and a value. Comparing the query with all the keys gives weights, and the token\'s new representation is the weighted mix of the values.',
      'Transformers run many of these attention heads in parallel, each free to specialise in a different kind of relationship, and stack many layers of them. The 2017 paper "Attention Is All You Need" showed that attention alone, without recurrence, was enough to build state-of-the-art models, and it is the foundation of today\'s large language models.',
      'The cost: plain attention compares every token with every other one, so compute grows with the square of the sequence length. Much research on long context windows is about making attention cheaper.'
    ],
    related: ['context-window-stout', 'dropout-sour']
  },
  'hallucination-spritz': {
    concept: 'Hallucination',
    oneLine: 'When a model states something false or invented with the same fluency and confidence as something true.',
    body: [
      'Language models are trained to produce plausible continuations of text. Most of the time plausible and true line up, but not always: a model may invent a citation, a function that does not exist in a library, or a detail of someone\'s biography, because it fits the pattern of what such text usually looks like.',
      'Hallucinations are more likely when a question goes beyond what the model learned, when it is pushed to answer rather than admit uncertainty, or when details are rare in its training data. Fluency makes them hard to spot.',
      'Common defences include grounding answers in retrieved documents and quoting them, giving models tools to look things up or run code instead of guessing, asking for citations that can be checked, training models to say "I don\'t know", and verifying important claims independently.'
    ],
    related: ['temperature-zero', 'temperature-one-five']
  },
  'local-minimum': {
    concept: 'Local minimum',
    oneLine: 'A point where every small step makes things worse, even though a better point exists somewhere else.',
    body: [
      'Picture the loss as a landscape of hills and valleys, with gradient descent walking downhill. A local minimum is the bottom of a valley that is not the deepest one. Every direction looks uphill, so plain gradient descent stops there.',
      'This was long feared as a major obstacle. In the very high-dimensional landscapes of large networks it turned out to matter less than expected: most points where the gradient is zero are saddle points (downhill in some directions), and many local minima are about as good as the best one.',
      'Noise from mini-batches, momentum, learning-rate schedules and restarts all help training escape poor spots. The house special is named after the comfortable feeling of a local minimum: once you find it, you stop looking for anything better.'
    ],
    related: ['gradient-espresso', 'warm-restart']
  },
  'warm-restart': {
    concept: 'Warm restarts and learning rate schedules',
    oneLine: 'Periodically raising the learning rate again during training, so the model can jump out of a valley and settle into a better one.',
    body: [
      'The learning rate is rarely kept constant. A common pattern is a short warm-up, where it rises from near zero so early updates do not destabilise the model, followed by a decay, often along a cosine curve, so the final steps are small and precise.',
      'Warm restarts, introduced in the SGDR paper by Loshchilov and Hutter in 2016, repeat that cosine decay several times. Each restart jumps the learning rate back up, giving the optimiser enough energy to leave the current valley and explore. The model is "warm" because it keeps its weights instead of starting over.',
      'Snapshots taken at the end of each cycle can even be averaged or combined, since each one tends to sit in a different good region of the landscape.'
    ],
    related: ['local-minimum', 'gradient-espresso']
  }
};
