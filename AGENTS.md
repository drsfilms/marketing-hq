# For every agent that works here

- **Texts for people** (posts, articles, pages, emails, ads, scripts) are written with [shared/writing.py](shared/writing.py): GPT writes from facts, a Claude model reads, a script checks. The steps are in [shared/WRITING.md](shared/WRITING.md). A project's own rules win over it. Never show or save a text that `writing.py check` stops, and say so when a step was left out.
- Outside tools go through the shared clients. Paid calls, posts, emails, ad changes and deploys need a yes first. See [AUTHORING.md](AUTHORING.md).
