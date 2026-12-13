# zipstream-worker

A Cloudflare Worker that streams zips for [laravel-zipstream](https://github.com/stechstudio/laravel-zipstream). Your Laravel app decides what goes in a zip, hands the download to the Worker, and the PHP worker is free in milliseconds. The Worker builds the zip on the fly from S3, R2 or any URL, with no server to run.

```php
return Zip::create('photos.zip', $files)->handoff();
```

It speaks the same hand-off protocol as [zipstream-server](https://github.com/stechstudio/zipstream-server) in service mode, so the package's `service` driver works with either. Use the Worker where you'd rather not run a box, as on Laravel Cloud.

## How it works

1. Laravel signs the zip's file list, with a presigned URL for each file, and POSTs it to the Worker.
2. The Worker replies with a one-time download ID and the zip's exact size.
3. Laravel redirects the visitor to `https://<worker>/zips/<id>`.
4. The Worker streams the zip, reading each file from its URL as it goes. The visitor sees the full size from the start, so the browser shows real progress.
5. When the download ends, the Worker POSTs a signed callback, and the package fires `ZipHandoffComplete`.

`cache()` and `saveTo()` work too, for zips up to 100 MiB. Laravel presigns a `PUT` URL, so the Worker never holds your cloud credentials.

## Deploy

You need a Cloudflare account on **Workers Paid** ($5 a month). A big zip takes more CPU time than the free plan allows: about 2.4 seconds per GiB.

1. Clone this repo and install:

    ```sh
    git clone https://github.com/stechstudio/zipstream-worker
    cd zipstream-worker
    npm ci
    ```

2. Log in to Cloudflare, or set `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`:

    ```sh
    npx wrangler login
    ```

3. Deploy:

    ```sh
    npx wrangler deploy
    ```

    Wrangler prints the Worker's address, such as `https://zipstream-worker.<your-subdomain>.workers.dev`. To serve it from your own domain, add a [custom domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/).

4. Add an app. Pick a key for it, made of letters, digits and underscores:

    ```sh
    npm run add-app myapp
    ```

    This makes a secret, stores it on the Worker as `ZIPSTREAM_APP_myapp`, and prints the lines to put in the app's environment. Run it once for each app. Running it again for the same key replaces that app's secret. To remove an app, run `npx wrangler secret delete ZIPSTREAM_APP_myapp`.

5. Check it answers:

    ```sh
    curl https://zipstream-worker.<your-subdomain>.workers.dev/health
    # {"versions":[1],"build":"worker-1.3.0"}
    ```

## Set up Laravel

Set the lines `add-app` printed in the app's environment:

```bash
ZIPSTREAM_HANDOFF_DRIVER=service
ZIPSTREAM_HANDOFF_URL=https://zipstream-worker.<your-subdomain>.workers.dev
ZIPSTREAM_HANDOFF_KEY=myapp
ZIPSTREAM_HANDOFF_SECRET=...
```

Then check the whole path:

```sh
php artisan zipstream:handoff-check
```

The package's [README](https://github.com/stechstudio/laravel-zipstream#hand-off-the-zip) covers the rest: events, fallbacks, and what can't be handed off.

Version 1.0 read every app from one `ZIPSTREAM_APPS` secret, a JSON object of key to secret. That still works, alongside per-app secrets. If both name the same key, the per-app secret wins.

## Run it near your files

By default, Cloudflare runs the Worker in the data center nearest the visitor. If your files are in S3, every file is then a round trip from that data center to the bucket's region. For a zip of many files, those round trips add up.

Tell Cloudflare where the files are, and it runs the Worker in the data center closest to that region instead. Add a placement hint to `wrangler.jsonc`, with your bucket's region, and deploy again:

```jsonc
"placement": { "region": "aws:us-east-1" },
```

The zip still reaches the visitor over Cloudflare's network. To check the hint took, look for a `cf-placement` header on a download, such as `cf-placement: remote-IAD`. Its last part names the data center the Worker ran in.

We timed zips of S3 files in `us-east-1`, downloaded from the US Southeast. Each cell is three runs, except where noted:

| Zip | No hint | `aws:us-east-1` | `aws:eu-west-1` (wrong region) |
|---|---|---|---|
| 500 files of 4 KB | 11.8 s | 6.0 s | 38.6 s (one run) |
| 200 files of 1 MB | 9.5 to 12.5 s (a third run took 54.7 s) | 3.8 to 5.5 s | not run |

The hint cost about 0.1 seconds before the first byte. Name the wrong region and every zip gets much slower, so match it to the bucket.

A Worker runs in one place. If your buckets are in more than one region, deploy a Worker for each. Copy `wrangler.jsonc`, change its `name` and `placement`, and pass the copy with `-c`:

```sh
npx wrangler deploy -c wrangler.ca.jsonc
npm run add-app myapp -- -c wrangler.ca.jsonc
```

Each Worker has its own address and its own app secrets, so point each app at the Worker near its files.

## Send file sizes

The Worker needs every file's size before it can say how big the zip is. When the list leaves a size out, the Worker asks the file's URL for it, six at a time. That's quick for a few files and slow for thousands: 5,000 lookups take over a minute, past the package's 30-second wait, and PHP streams the zip instead.

So send sizes. laravel-zipstream 5.14 and later fill in missing sizes for S3 files that share a folder with a few bulk listings, which needs `s3:ListBucket`, and you can set a size yourself when you have it on hand, such as from your database:

```php
$zip->add(File::makeFromDisk('s3', $photo->key, $photo->name)->setFilesize($photo->bytes));
```

## Cache and save

- **Save:** the Worker writes the zip to the target and replies once it's there. If the app hangs up first, the upload stops short and nothing is stored.
- **Cache:** the Worker writes a copy while the visitor downloads. If the cache fails, the download carries on, and the callback reports it.

One difference from zipstream-server: a Worker gets only 30 seconds after its visitor leaves. The Worker gives the cache 15 of those to finish and keeps the rest for the callback. A cache that can't finish in time is dropped, and the callback reports it as failed. So a cache is certain only when the visitor finishes the download.

### Caches and saves stop at 100 MiB

Cloudflare cuts off any request body a Worker sends past 100 MiB (104,857,600 bytes), and a target takes the zip in one `PUT`. So the Worker caches or saves a zip only up to 100 MiB, and checks before it writes anything:

- A bigger cache is skipped. The download goes on, and the callback reports the cache as failed. The Worker says so up front too: its reply to the app's `POST` carries the same `cache` result, so the app can send the zip to another server instead.
- A bigger save is refused with `target_too_large`, and the reply gives the zip's `size`. laravel-zipstream 5.14 and later then save the zip with PHP, as long as it fits the target.

Downloads have no such limit. Cloudflare can [raise the upload limit](https://developers.cloudflare.com/durable-objects/platform/limits/#outbound-http-request-body-size) on request. A multipart upload, with PHP signing each part, would remove it; it isn't built yet.

## Limits

- **Downloads:** no time limit while the visitor stays connected. When Cloudflare updates its runtime, a download in progress gets 20 minutes to finish before it's cut off. On a slow connection, a very large zip can hit that.
- **Zip size:** about 100 GB, and less for many files: each 10,000 files use as much CPU as about 13 GB. Cloudflare stops a download after 5 minutes of CPU, so the Worker refuses a bigger zip with `too_large`, and PHP streams it instead. Use [zipstream-server](https://github.com/stechstudio/zipstream-server) as a service for bigger zips.
- **Lists:** at most 32 MiB, which holds 20,000 to 50,000 files with presigned URLs, depending on how long the URLs are. A bigger list runs a Worker out of memory, so the Worker refuses it with `too_large`, and PHP streams the zip instead.
- **Stalled files:** a file that sends nothing for 30 seconds fails the zip, and so does one that gets no answer in 30 seconds on each of three tries. The visitor gets a cut-off download, and the callback reports the error.
- **Download IDs:** an ID lasts 5 minutes and works once. A `HEAD` request doesn't use it up.
- **Local files:** the Worker can't read or write local paths. A list that names one is refused with `bad_path`.
- **Compression:** files are stored as-is. Photos, videos and archives don't compress anyway.

## Cost

Each download costs one Worker request, a few Durable Object requests, and the CPU time to read and checksum the files: about 2.4 seconds per GiB. Workers Paid includes 30 million CPU milliseconds a month, about 12 TB of zips, and charges $0.02 per million after that. Cloudflare doesn't charge for bandwidth. Files in R2 cost nothing to send out either; files in S3 cost S3's usual egress.

## How it's built

- `src/zip.js` writes a store-only zip, with Zip64 for big files and big zips. It predicts the exact size before writing a byte, so the response has a `Content-Length`.
- Each file is read 512 KiB at a time with a BYOB reader and checksummed with the runtime's native CRC-32. The next few files open ahead of time, so there's no pause between them.
- A pending list lives in its own Durable Object, keyed by the download ID. Taking it reads and deletes it in one step, so an ID works once even if two requests race. An alarm clears it after 5 minutes.
- The zip streams through a fan-out to the visitor, the cache and the save target at once. A failed cache drops out without stopping the download.

## Develop

```sh
npm test
```

The tests run in the Workers runtime, against a local server that stands in for S3 and the app.

## License

MIT
