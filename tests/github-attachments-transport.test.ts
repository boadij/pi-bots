import assert from "node:assert/strict";
import { test } from "node:test";
import { downloadGitHubAttachment } from "../extensions/github/github.ts";

const id = "12345678-1234-1234-1234-123456789abc";
const asset = "https://github.com/user-attachments/assets/" + id;
const headers = { "content-type": "application/octet-stream" };
const signal = new AbortController().signal;
const failed = (reason: string) => ({ status: "unavailable", reason });

test("only canonical public attachment requests; no credentials or automatic redirects", async () => {
  const budget = { attempts: 2, bytes: 10 };
  const calls: unknown[] = [];
  const bytes = Buffer.from([255, 0, 128]);
  const fetcher: typeof fetch = async (input, init) => {
    calls.push([input, init]);
    return new Response(bytes, { headers: { "content-type": "image/png" } });
  };
  const get = (url: string) => downloadGitHubAttachment(url, budget, 10, signal, fetcher);
  for (const url of [asset + "?secret", asset.replace("github.com", "github.com.example"), asset.replace("/assets", "/../assets")]) {
    assert.deepEqual(await get(url), failed("unavailable"));
  }
  const file = "https://github.com/user-attachments/files/123/my%20file.pdf";
  assert.deepEqual(await get(asset), { status: "available", bytes, fileName: id + ".png" });
  assert.deepEqual(await get(file), { status: "available", bytes, fileName: "my_file.pdf" });
  assert.deepEqual(await get(asset), failed("limit"));
  assert.deepEqual(calls, [asset, file].map(url => [url, { credentials: "omit", redirect: "manual", referrerPolicy: "no-referrer", signal }]));
  assert.deepEqual(budget, { attempts: 0, bytes: 4 });
});

const storage = "https://github-production-user-asset-6210df.s3.amazonaws.com";
const target = `${storage}/123/456-${id}.png?signed=fixture%2Fvalue`;
const redirect = (location = target, status = 302) => new Response(null, { status, headers: { location, "content-type": "text/html" } });
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const image = { "content-type": "image/png" };

test("one public PNG hop shares the signal, attempt and transfer limits", async () => {
  const budget = { attempts: 1, bytes: png.length };
  const calls: unknown[] = [];
  const result = await downloadGitHubAttachment(asset, budget, png.length, signal, async (input, init) => {
    calls.push([input, init]);
    return input === asset ? redirect() : new Response(png, { headers: image });
  });
  assert.deepEqual(result, { status: "available", bytes: png, fileName: id + ".png" });
  assert.deepEqual(calls, [asset, target].map(url => [url, { credentials: "omit", redirect: "manual", referrerPolicy: "no-referrer", signal }]));
  assert.deepEqual(budget, { attempts: 0, bytes: 0 });
});

const documentUrl = "https://github.com/user-attachments/files/36289148/my%20notes.txt";
const objectUrl = "https://objects.githubusercontent.com/github-production-repository-file-5c1aeb/123/36289148?signed=fixture";

test("one public text document hop preserves the canonical safe name and transfer limits", async () => {
  const budget = { attempts: 1, bytes: 5 };
  const calls: unknown[] = [];
  const result = await downloadGitHubAttachment(documentUrl, budget, 5, signal, async (input, init) => {
    calls.push([input, init]);
    return input === documentUrl ? redirect(objectUrl) : new Response("notes", { headers: {
      "content-type": "text/plain; charset=utf-8", "content-disposition": 'attachment; filename="other.txt"',
    } });
  });
  assert.deepEqual(result, { status: "available", bytes: Buffer.from("notes"), fileName: "my_notes.txt" });
  assert.deepEqual(calls, [documentUrl, objectUrl].map(url => [url, { credentials: "omit", redirect: "manual", referrerPolicy: "no-referrer", signal }]));
  assert.deepEqual(budget, { attempts: 0, bytes: 0 });
});

test("document redirects require the exact raw object namespace and original ID", async () => {
  for (const location of [objectUrl.replace("36289148", "36289149"), objectUrl.replace("objects.", "other."),
    objectUrl.replace("5c1aeb", "other"), objectUrl.replace("/123", "/0"), objectUrl.replace("/123", "/x/../123"),
    objectUrl.split("?")[0], objectUrl + "#fragment", target]) {
    let calls = 0;
    const result = await downloadGitHubAttachment(documentUrl, { attempts: 1, bytes: 100 }, 100, signal, async () => {
      calls++;
      return redirect(location);
    });
    assert.deepEqual(result, failed("unavailable"));
    assert.equal(calls, 1);
  }
});

test("only a final 200 plain text document qualifies, not HTML or direct text", async () => {
  for (const final of [redirect(objectUrl), new Response("notes", { status: 206 }), new Response("notes", { headers }),
    new Response("notes", { headers: { "content-type": "text/html" } }), new Response("<html>login")]) {
    let calls = 0;
    assert.deepEqual(await downloadGitHubAttachment(documentUrl, { attempts: 1, bytes: 100 }, 100, signal,
      async () => ++calls === 1 ? redirect(objectUrl) : final), failed("unavailable"));
    assert.equal(calls, 2);
  }
  assert.deepEqual(await downloadGitHubAttachment(documentUrl, { attempts: 1, bytes: 100 }, 100, signal,
    async () => new Response("notes")), failed("unavailable"));
});

test("only the verified raw PNG redirect for this asset is requested", async () => {
  for (const location of [target.replace("https:", "http:"), target.replace(storage, storage + ".example"),
    target.replace("//", "//user@"), target.replace(storage, storage + ":444"), target + "#", target.split("?")[0],
    target.replace("/123", "/x/../123"), target.replace("/123", "/0"), target.replace("456-", "01-"),
    target.replace(id, id.toUpperCase()), target.replace(".png", ".jpg"), target.replace("/456", "%2F456")]) {
    let calls = 0;
    const result = await downloadGitHubAttachment(asset, { attempts: 1, bytes: 100 }, 100, signal, async () => {
      calls++;
      return redirect(location);
    });
    assert.deepEqual(result, failed("unavailable"));
    assert.equal(calls, 1);
  }
  for (const [url, status] of [[asset, 307], ["https://github.com/user-attachments/files/123/file.png", 302]] as const) {
    const result = await downloadGitHubAttachment(url, { attempts: 1, bytes: 100 }, 100, signal,
      async input => input === url ? redirect(target, status) : new Response(png, { headers: image }));
    assert.deepEqual(result, failed("unavailable"));
  }
});

test("PNG hop rejects further redirects, partial responses, wrong media and excess bytes", async () => {
  for (const final of [redirect(), new Response(png, { status: 206, headers: image }),
    new Response(png, { headers }), new Response("not PNG", { headers: image })]) {
    let calls = 0;
    const result = await downloadGitHubAttachment(asset, { attempts: 1, bytes: 100 }, 100, signal,
      async () => ++calls === 1 ? redirect() : final);
    assert.deepEqual(result, failed("unavailable"));
    assert.equal(calls, 2);
  }
  const budget = { attempts: 1, bytes: 100 };
  assert.deepEqual(await downloadGitHubAttachment(asset, budget, 10, signal,
    async input => input === asset ? redirect() : new Response(png, { headers: image })), failed("too_large"));
  assert.equal(budget.bytes, 100 - png.length);
});

test("rejects unverified redirects, errors, pages and bad lengths without reading their bodies", async () => {
  const cases: ResponseInit[] = [
    { status: 302, headers: { ...headers, location: "https://example.org/?signed" } },
    { status: 404, headers }, { status: 206, headers }, { headers: { "content-type": "text/html" } },
    { headers: { "content-type": "application/json" } }, { headers: { ...headers, "content-length": "1x" } },
    { headers: { ...headers, "content-length": "5" } },
  ];
  for (const init of cases) {
    let cancelled = false;
    const budget = { attempts: 2, bytes: 10 };
    const result = await downloadGitHubAttachment(asset, budget, 4, signal, async () =>
      new Response(new ReadableStream({ cancel() { cancelled = true; } }), init));
    assert.deepEqual(result, failed(new Headers(init.headers).get("content-length") === "5" ? "too_large" : "unavailable"));
    assert.ok(cancelled);
    assert.deepEqual(budget, { attempts: 1, bytes: 10 });
  }
  assert.deepEqual(await downloadGitHubAttachment(asset, { attempts: 1, bytes: 50 }, 50, signal,
    async () => new Response("<!DOCTYPE html><html>login", { headers })), failed("unavailable"));
});

test("charges truncated, failed and oversized streams against the same turn", async () => {
  const budget = { attempts: 5, bytes: 9 };
  for (const length of ["3", "1"]) {
    assert.deepEqual(await downloadGitHubAttachment(asset, budget, 9, signal, async () =>
      new Response("ab", { headers: { ...headers, "content-length": length } })), failed("transfer_failed"));
  }
  let first = true;
  const broken = new ReadableStream({ pull(controller) {
    if (!first) throw new Error("private provider diagnostic");
    controller.enqueue(Buffer.from("ab"));
    first = false;
  } });
  assert.deepEqual(await downloadGitHubAttachment(asset, budget, 9, signal,
    async () => new Response(broken, { headers })), failed("transfer_failed"));
  assert.deepEqual(budget, { attempts: 2, bytes: 3 });
  assert.deepEqual(await downloadGitHubAttachment(asset, budget, 9, signal,
    async () => new Response("abcd", { headers })), failed("too_large"));
  assert.deepEqual(await downloadGitHubAttachment(asset, budget, 9, signal,
    async () => new Response("a", { headers })), failed("limit"));
  assert.deepEqual(budget, { attempts: 1, bytes: 0 });
});

test("shared deadline cancels pending reads without waiting for cleanup", { timeout: 1000 }, async () => {
  const controller = new AbortController();
  const budget = { attempts: 2, bytes: 10 };
  let cancelled = false;
  const get = () => downloadGitHubAttachment(asset, budget, 10, controller.signal, async () => {
    setImmediate(() => controller.abort());
    return new Response(new ReadableStream({
      start(stream) { stream.enqueue(Buffer.from("abc")); },
      cancel() { cancelled = true; return new Promise<void>(() => {}); },
    }), { headers });
  });
  assert.deepEqual(await get(), failed("limit"));
  assert.ok(cancelled);
  assert.deepEqual(await get(), failed("limit"));
  assert.deepEqual(budget, { attempts: 1, bytes: 7 });
});
