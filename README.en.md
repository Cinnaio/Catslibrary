> **Disclaimer** You are responsible for how you deploy, operate, and use this software, and for making sure you have the rights to import, retrieve, and distribute any content you use.

[简体中文](README.md) · **English**

# ![Cat’s Library](docs/assets/readme/flower-library.webp)

Cat’s Library is a **self-hosted library for Chinese-language novels**. Import your collection and keep reading in your browser or on your iPhone. When you want to write the next chapter, the AI writing assistant can use earlier chapters and character notes to help you plan the plot and draft the text.

[Quick start](#quick-start) · [Server deployment](docs/deployment.md) · [iOS client](ios/README.md) · [Releases and downloads](https://github.com/Cinnaio/Catslibrary/releases)

## Features

- **Build your library.** Import TXT, EPUB, JSON, or ZIP files from the admin dashboard and review the chapters before adding them. For ongoing novels with a configured source, schedule checks for new chapters. Supported sources depend on the installed adapters.
- **Read across devices.** Sign in to the same site with the same account to sync your bookshelf, bookmarks, and progress between the web reader and iPhone. Adjust the typeface, line spacing, and page theme, or search within a book. Download chapters to read offline on iPhone.
- **Organize a private bookshelf.** Group favorites, pin books you want to keep handy, and save a note about why you liked a book. Your groups and notes sync with your account and are visible only to you.
- **Write with context from the book.** Once a text model is configured, administrators can explore plot analysis and character relationships for a selected range of chapters, and use the writing assistant to plan, draft, or revise chapters. You can edit drafts as often as you like and confirm when one is ready to publish.

## Quick start

You’ll need Git, the Node.js version specified in [`.node-version`](.node-version), and access to a PostgreSQL 14 or newer database.

```bash
git clone https://github.com/Cinnaio/Catslibrary.git
cd Catslibrary
npm ci
npm run dev
```

1. Open the [local setup wizard](http://localhost:5173/install), enter your database connection details, and create the first administrator. Database migrations run when you first connect.
2. Sign in to the admin dashboard, open **Library** (`作品库`) in the sidebar, and click **Import Books** (`导入书籍`). Choose a TXT or EPUB file, review the title and chapters, and confirm the import.
3. Return to the library, open the book you just imported, and start reading the first chapter.

By default, the development web app runs on port `5173` and forwards `/api` requests to the API on port `8787`. You can also configure the database ahead of time using the [example environment file](.env.example).

## Screenshots

![The Paper Moon Post Office pinned on the desktop bookshelf, with its first chapter open in the mobile web reader](docs/assets/readme/interface-preview.webp)

Full-size screenshots · [Desktop bookshelf](docs/assets/readme/bookshelf.webp) · [Mobile web reader](docs/assets/readme/reader-mobile.webp)

## Deployment and development

The linked guides are in Chinese.

| I want to… | Start here |
| --- | --- |
| Run my own site on a server | [Deployment guide](docs/deployment.md) |
| Build the iPhone app for my site | [iOS build and installation guide](ios/README.md) · [Change the built-in server address](ios/Catslibrary/Networking/ServerConfig.swift) |
| Configure a model, chapter updates, or backups | [Configuration guide](docs/configuration.md) · [Writing with the assistant](docs/ai-agent.md) |
| Work on the web app, API, or iOS client | [Development guide](docs/development.md) · [Design guidelines](DESIGN.md) |
| Check what changed and what shipped | [Changelog](CHANGELOG.md) · [Release records](docs/releasing.md) |

This repository contains the React web app, the Hono API, and the native SwiftUI client. The client requires iOS 26 or later. Change the built-in server address before building it for your own site.

[Full documentation index](docs/README.md)

## License

The public core code in this repository is licensed under the [Apache License 2.0](LICENSE). Bundled third-party materials retain their own licenses, including the [SIL Open Font License 1.1 for the bundled fonts](web/fonts/OFL.txt). Private source adapters maintained in separate repositories are governed by their own terms.
