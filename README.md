◈ QuizForge

A dynamic, fully-featured trivia quiz app built with **vanilla HTML, CSS, and JavaScript** — no frameworks, no build steps. Powered by the [Open Trivia DB](https://opentdb.com) API.

![Quiz App](https://img.shields.io/badge/Vanilla-JS-yellow?style=flat-square) ![No Build](https://img.shields.io/badge/No%20Build%20Step-Required-green?style=flat-square) ![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)

✨ Features

- 🎯 24+ categories loaded live from the OpenTDB API
- 🎚️ Difficulty selector — Any, Easy, Medium, Hard
- 📄 5 questions per page, fetched in batches of 10
- ✅ Live scoring panel— Answered, Correct, Wrong, Page progress
- 🔒 Session token management— persisted in localStorage with 6-hour expiry, auto-refreshed
- 🔁 Full error recovery — handles all 5 OpenTDB response codes automatically
- 💾 Progress saved — page refresh restores your session
- 🌙 Light / Dark theme toggle — preference saved across sessions
- 🛡️ XSS-safe — all API text inserted via `textContent`, never `innerHTML`
- ⌨️ Keyboard accessible — full tab/enter navigation
- 📱 Responsive — works on mobile and desktop

🚀 Getting Started
Live Demo
[View Live App](https://aila-amir.github.io/quizforge/)

No installation or build step needed.

1. Clone the repository:
```bash
   git clone https://github.com/aila-amir/quizforge.git
```
2. Open the folder and launch `index.html` in your browser — or use **Live Server** in VS Code.

That's it. The app connects to the Open Trivia DB API directly from the browser.
