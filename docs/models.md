# Coding models

My coding-model tier list and routing notes live in one place: [Beast's coding models page](https://github.com/GLDRoger/beast/blob/main/docs/models.md).

Jevis doesn't depend on that ranking — its tips only branch on model family (`claude`, `gpt`, or `other`), as covered in [Tips and hooks](tips.md).

Beast assigns work. Jevis does not select the coding agent or change the critic when the default changes. `gpt-6.3-astra`, `openai/gpt-6.3-astra` and `openrouter/openai/gpt-6.3-astra` receive the same GPT guidance. Claude IDs can likewise use the `anthropic/` or `openrouter/anthropic/` prefix. Unknown namespaces get generic tips.
