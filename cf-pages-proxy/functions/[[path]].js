export async function onRequest(context) {
  const { request, env } = context;
  const { pathname, search, host } = new URL(request.url);

  if (pathname === "/__set_origin" && request.method === "POST") {
    const auth = request.headers.get("authorization") || "";
    if (!env.ADMIN_SECRET || auth !== `Bearer ${env.ADMIN_SECRET}`) {
      return new Response("Unauthorized", { status: 401 });
    }
    const { origin } = await request.json();
    if (!origin || !origin.startsWith("https://")) {
      return new Response("Invalid origin", { status: 400 });
    }
    await env.TUNNEL_KV.put("origin", origin.replace(/\/+$/, ""));
    return new Response(JSON.stringify({ ok: true, origin }), {
      headers: { "content-type": "application/json" },
    });
  }

  const origin = await env.TUNNEL_KV.get("origin");
  if (!origin) {
    return new Response("Origin not configured", { status: 503 });
  }

  const targetUrl = new URL(pathname + search, origin);
  const headers = new Headers(request.headers);
  headers.delete("host");
  headers.set("x-forwarded-host", host);
  headers.set("x-forwarded-proto", "https");

  const init = {
    method: request.method,
    headers,
    redirect: "manual",
  };
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body;
  }

  try {
    const upstream = await fetch(targetUrl.toString(), init);
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: upstream.headers,
    });
  } catch (err) {
    return new Response(
      JSON.stringify({ ok: false, error: "Tunnel upstream unreachable", detail: String(err) }),
      { status: 502, headers: { "content-type": "application/json" } }
    );
  }
}
