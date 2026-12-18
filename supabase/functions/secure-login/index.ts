// Facility Command — secure-login Edge Function
//
// Account lockout after repeated failed sign-ins. A not-yet-authenticated
// client can't read or update user_roles itself (RLS requires an
// authenticated session), so this runs server-side with the service-role
// key: it checks lock status before attempting sign-in, tracks failed
// attempts, and locks the account after 3 in a row. An admin unlocks it
// from User Management.
//
// Deploy: supabase functions deploy secure-login
// Called by: LoginScreen in src/App.tsx and the sign-in form in
// src/AssetPage.jsx, both unauthenticated.

import { createClient } from "npm:@supabase/supabase-js@2";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const MAX_ATTEMPTS = 3;

function json(body: unknown, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const { email, password } = await req.json();
    if (!email || !password) return json({ error: "Email and password are required" }, 400);

    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
    const { data: userRow } = await admin
      .from("user_roles")
      .select("id, locked, failed_login_attempts")
      .eq("email", email)
      .maybeSingle();

    if (userRow?.locked) {
      return json({ error: "This account is locked after multiple failed sign-in attempts. Contact your administrator to unlock it.", locked: true }, 423);
    }

    const anon = createClient(SUPABASE_URL, ANON_KEY);
    const { data: signInData, error: signInErr } = await anon.auth.signInWithPassword({ email, password });

    if (signInErr) {
      if (userRow) {
        const attempts = (userRow.failed_login_attempts || 0) + 1;
        const willLock = attempts >= MAX_ATTEMPTS;
        await admin.from("user_roles").update({
          failed_login_attempts: attempts,
          locked: willLock,
          locked_at: willLock ? new Date().toISOString() : null,
        }).eq("id", userRow.id);
        if (willLock) {
          return json({ error: "Incorrect password. This account is now locked after 3 failed attempts — contact your administrator.", locked: true }, 423);
        }
        return json({ error: `Incorrect password. ${MAX_ATTEMPTS - attempts} attempt(s) remaining before this account is locked.`, attemptsRemaining: MAX_ATTEMPTS - attempts }, 401);
      }
      return json({ error: signInErr.message }, 401);
    }

    if (userRow && (userRow.failed_login_attempts || 0) > 0) {
      await admin.from("user_roles").update({ failed_login_attempts: 0 }).eq("id", userRow.id);
    }

    return json({ access_token: signInData.session?.access_token, refresh_token: signInData.session?.refresh_token }, 200);
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "Unexpected error" }, 500);
  }
});
