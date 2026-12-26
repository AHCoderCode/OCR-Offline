# Shared offline plate database

This feature keeps plate recognition local and adds an optional shared database.

## Data stored

The central \`ocr_master.plates\` table contains:
- \`plate\`: the normalized number-plate text, unique across every phone.
- \`confidence\`: the OCR character-confidence percentage from 0 to 100.

The internal numeric \`id\` is only a synchronization cursor. Each phone also has local helper tables named \`pending_sync\` and \`sync_state\`; they are not extra plate data.

## Architecture

1. OCR detection and recognition continue to run on the phone.
2. A new result is saved to that phone's SQLite database immediately, including while offline.
3. A repeat scan on that phone returns \`ALREADY_SAVED\`.
4. When internet is available, the app uploads pending records to the Vercel API and downloads newer central records.
5. A different phone can only see an offline record after the first phone has uploaded it and the other phone has synchronized.

No laptop has to stay connected. This is eventual synchronization: phones that are offline cannot exchange new records until they can reach the hosted API.

## Create the central table

Run the SQL in \`database/schema.sql\` in the TiDB SQL editor. Keep the TiDB connection password private. It is used only by the server, never by the Android app.

## Deploy the API

The TiDB Cloud cluster display name is `ocr-database`; its database is `ocr_master`; the central table is `plates`. The cluster display name is not the connection hostname. Copy the exact public endpoint hostname and database username from TiDB Cloud's Connect dialog.

Deploy this repository to a Vercel project using the repository root as the project root. The API endpoint is \`/api/plates\`. Do not set the Vercel root directory to \`api\`.

Add these Vercel environment variables to Production and Preview as needed:

- \`TIDB_HOST\`: the TiDB public host.
- \`TIDB_PORT\`: \`4000\`.
- \`TIDB_USER\`: the TiDB database username.
- \`TIDB_PASSWORD\`: the TiDB database password.
- \`TIDB_DATABASE\`: \`ocr_master\`.
- \`SYNC_ACCESS_PASSWORD\`: a separate, long sync password shared only with the phones allowed to join this database. Use at least 16 characters. This is not the TiDB password.
- \`SYNC_TOKEN_SECRET\`: a separate random secret of at least 32 characters. Never put it in the app or GitHub source.

The API uses TLS for the TiDB connection. Vercel environment variables are read by the server at runtime; save them as secrets in Vercel, not in source files.

## Configure the Android build

Set \`VITE_PLATE_SYNC_API_URL\` to the full HTTPS API URL, for example \`https://your-vercel-project.vercel.app/api/plates\`, for every build that will be installed on phones.

For a GitHub Actions APK build, add \`VITE_PLATE_SYNC_API_URL\` as a GitHub Actions repository variable and expose it to the \`npm run build:offline\` step as an environment variable. This URL is public configuration, not a database credential. The app cannot infer the public API hostname from its packaged Capacitor WebView.

The first time a phone synchronizes, the app asks for the separate \`SYNC_ACCESS_PASSWORD\`. It then stores a short-lived bearer token in Android secure storage. The TiDB database password is never entered in the app. The bearer token expires after 30 days; the phone will ask for the shared sync password again when needed.

## Important behavior

- \`NEWLY SAVED\` means the plate was added to this phone's local database during this scan.
- \`ALREADY SAVED\` means the plate was already on this phone, either from an earlier scan or a previous download from the central database.
- If internet is unavailable, the phone keeps the record locally and queues it for synchronization.
- If synchronization fails, pending records are not deleted.
- The first version of a plate record accepted by the central database is canonical. Later duplicates do not create another row.
- The local OCR score is a model score, not a verified probability or an official vehicle-registration result.

## Security and deployment notes

The app uses a separate shared sync password to authorize devices and HMAC-signed, expiring bearer tokens for subsequent requests. The TiDB password and token-signing secret stay on the server. Do not add any of these secrets to GitHub source code, the APK, or screenshots.

The API's public health endpoint only checks connectivity; all uploads and downloads require a valid bearer token. Rotate \`SYNC_TOKEN_SECRET\` to invalidate issued device tokens, and change \`SYNC_ACCESS_PASSWORD\` to prevent new authentications with the old password.

The SQLite dependency uses SQLCipher in its native implementation even when a database is created in no-encryption mode. Review the dependency's distribution and export notices before publishing the APK.
