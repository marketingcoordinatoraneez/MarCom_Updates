# MarCom Update Dashboard

A live replacement for the weekly MarCom Updates deck. One link for the manager, one password for the team.

- **Project summary**: category, project, goals, progress and status for every project (slides 2 to 8 of the deck).
- **Project details**: sections with text, images and links, each one optionally tied to a project (slides 9 to 15).
- **Edit mode**: password protected. Type in any cell, add images and links. Changes save automatically and show for everyone with the link, with no redeploy.

The starting content is the 25th November 2026 deck: 32 projects, 7 detail sections, 29 images.

## Deploy (GitHub + Netlify)

1. Create a GitHub repository and upload everything in this folder (keep the folder structure).
2. In Netlify, add a new project and import that repository. The build settings come from `netlify.toml`, so leave them as they are.
3. In the Netlify project settings, open **Environment variables** and add:

   | Name | Required | What it does |
   |---|---|---|
   | `EDIT_PASSWORD` | Yes | The team password for edit mode. Share it only with people who should edit. |
   | `VIEW_PASSWORD` | No | If set, the dashboard also asks for this password before showing anything. |
   | `SESSION_SECRET` | No | Any long random text. Adds a second secret to sign-in sessions. |

   Make sure each variable is available to **Functions**.
4. Trigger a new deploy (environment variables only apply to deploys made after they are added).
5. Open the site address, select **EDIT DASHBOARD**, enter your name and the edit password.

Until `EDIT_PASSWORD` is set, the dashboard is read-only.

## How the team uses it

- **View**: open the link. The page checks for new updates every 45 seconds and whenever the tab is reopened.
- **Edit**: select EDIT DASHBOARD and sign in. The yellow bar shows the save status. "Saved. Live for everyone" means the manager can see it.
- **Text**: click any cell and type. Use the bar for bold, italic, headings, lists and links. Pasted web addresses become links on their own.
- **Images**: in a detail section, select ADD IMAGES, drag files in, or paste a screenshot. JPG, PNG, GIF and WebP. Large photos are resized in the browser before upload.
- **Videos**: in a detail section, paste a Vimeo link and select ADD VIDEO. Share links (`vimeo.com/123?fl=pl&fe=sh`) and unlisted links work. Viewers see a cover picture, press play and watch on the dashboard, or select OPEN ON VIMEO. Videos in the PDF appear as links.
- **Links**: ADD LINK in a detail section takes a label and an address.
- **Projects**: ADD PROJECT, the plus button on a row (adds below), the arrows (reorder) and the bin (delete, select twice to confirm).
- **Details for a project**: ADD DETAILS on a row creates a linked section. The summary row then shows VIEW DETAILS.
- **Two people at once**: fine. Edits to different projects or sections are merged. If two people change the same project at the same moment, the later save wins for that project.
- **Undo a mistake**: VIEW HISTORY in the edit bar lists earlier versions (one copy at most every 10 minutes, last 60 kept). RESTORE VERSION brings one back.
- **PDF**: DOWNLOAD REPORT saves the whole dashboard (summary, details, images and links) as a PDF file, for example `MarCom-Updates-25th-November-2026.pdf`.
- Sign-in lasts 12 hours per browser. Use SIGN OUT on shared computers.

## Change the password

Edit `EDIT_PASSWORD` in Netlify and trigger a deploy. Everyone is signed out and needs the new password.

## Where the content lives

- Text and structure: Netlify Blobs store `marcom-dashboard`. Uploaded images: store `marcom-dashboard-images`.
- Content is **not** stored in GitHub, so new deploys never overwrite the team's updates.
- `server/seed.mjs` and `public/assets/seed/` hold the starting content from the deck. They are only used until the first save.
- Deploy Previews and branch deploys read and write the same live content as production.
- With `VIEW_PASSWORD` set, the text is locked. Image files stay reachable by their direct address, which is a random 32-character name.

## Preview on your computer

Needs Node.js 20 or newer.

```
npm install
npm run dev
```

Open http://localhost:8888. The local edit password is `local-preview`. Local content is kept in `.local-data/` and never deployed.

## Files

```
public/                 the page: index.html, styles.css, app.js, fonts, starting images
public/report.js        builds the PDF for DOWNLOAD REPORT
public/vendor/          pdfmake 0.3.15 (MIT), the PDF library, loaded only on download
netlify/functions/api.mjs   the API: read, sign in, save, upload, history
server/clean.mjs        checks and cleans content before it is saved
server/seed.mjs         starting content from the deck
scripts/dev.mjs         local preview server
netlify.toml            Netlify settings and security headers
```

Fonts: Barlow and Barlow Condensed (SIL Open Font License 1.1), self-hosted in `public/assets/fonts/`.
