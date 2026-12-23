# Getting help

- **Questions and how-to:** open an [issue](https://github.com/elianrichard/giraffe/issues). Read the
  [README](README.md) and [docs/threat-model.md](docs/threat-model.md) first; many "why can Claude still..." questions
  are answered there.
- **Bugs:** open an issue with the bug report form. Include `giraffe --version`, `node --version`, your OS and the
  agent you use. Never paste a real secret value, a `.env` file or a full `giraffe` transcript that could contain one;
  `giraffe check` never prints values, but read its output before posting: a secret pasted as a key name can appear.
- **Security problems:** do not open an issue. Follow [SECURITY.md](SECURITY.md).
- **varlock itself:** giraffe is an unofficial companion to varlock and is not run by the varlock maintainers. Ask
  varlock questions in the varlock project, not here.

This is a small volunteer project. There is no paid support and no response-time promise outside SECURITY.md.
