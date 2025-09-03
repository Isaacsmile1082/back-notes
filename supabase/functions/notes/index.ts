// /supabase/functions/notes/index.ts
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import * as z from "zod";
import { subDays } from "date-fns";

// ---- schema (unchanged) ----
const contractSchema = z.object({
  show: z.enum(["all", "favorites", "mine"]).default("all"),
  period: z.coerce.number().int().min(1).max(365).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  sort: z.enum(["views", "rating", "createdAt"]).default("rating"),
  order: z.enum(["asc", "desc"]).default("desc"),
  subject: z.array(z.string()).default([]), // TODO: not applied server-side (M2M)
  category: z.array(z.string()).default([]), // TODO: not applied server-side (M2M)
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(10),
  q: z.string().trim().min(2).optional(),
}).refine((d) => !(d.period && (d.from || d.to)), {
  error: "Use either period or from/to, not both",
}).refine((d) => !(d.from && d.to) || d.from <= d.to, {
  error: "From date can't be greater than To date",
});

// ---- helpers ----
const startUTC = (d: Date) => {
  const x = new Date(d);
  x.setUTCHours(0, 0, 0, 0);
  return x;
};
const endUTC = (d: Date) => {
  const x = new Date(d);
  x.setUTCHours(23, 59, 59, 999);
  return x;
};

// map sort keys -> real columns in your schema
const SORT_MAP = {
  views: "views_count",
  rating: "avg_rating",
  createdAt: "created_at",
} as const;

Deno.serve(async (req) => {
  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_ANON_KEY") ?? "",
      {
        global: {
          headers: { Authorization: req.headers.get("Authorization")! },
        },
      },
    );

    // 1) Parse URL → validated inputs
    const sp = new URL(req.url).searchParams;
    const raw = {
      ...Object.fromEntries(sp.entries()),
      subject: sp.getAll("subject"),
      category: sp.getAll("category"),
    };
    const parsed = contractSchema.parse(raw);

    // 2) Choose effective period if no from/to/period provided
    const effective = {
      ...parsed,
      period: parsed.period ?? (parsed.from || parsed.to ? undefined : 30),
    };
    const select = `
  *,
  subjects${effective.subject?.length ? "!inner" : ""} ( id, name ),
  categories${effective.category?.length ? "!inner" : ""} ( id, name )
`;

    // 3) Compute time window
    let gteISO: string | undefined;
    let lteISO: string | undefined;

    if (effective.period) {
      const now = new Date();
      gteISO = startUTC(subDays(now, effective.period - 1)).toISOString();
      lteISO = endUTC(now).toISOString();
    } else if (effective.from || effective.to) {
      gteISO = effective.from
        ? startUTC(effective.from).toISOString()
        : undefined;
      lteISO = endUTC(effective.to ?? new Date()).toISOString();
    }

    // 4) Pagination + sorting
    const sortCol = SORT_MAP[effective.sort];
    const ascending = effective.order === "asc";
    const fromIdx = (effective.page - 1) * effective.limit;
    const toIdx = fromIdx + effective.limit - 1;

    // 5) Build query (NOTE: subjects/categories intentionally skipped)
    let q = supabase
      .from("notes")
      .select(select, { count: "exact" })
      .order(sortCol, { ascending });

    // time filters
    if (gteISO) q = q.gte("created_at", gteISO);
    if (lteISO) q = q.lte("created_at", lteISO);

    // free-text: title/summary
    if (effective.q) {
      const term = `%${effective.q}%`;
      q = q.or(`title.ilike.${term},summary.ilike.${term}`);
    }

    // show=mine (author is a uuid column in your ERD)
    if (effective.show === "mine") {
      const { data: u, error: ue } = await supabase.auth.getUser();
      if (ue) throw ue;
      const uid = u?.user?.id;
      if (uid) q = q.eq("author", uid);
    }

    // show=favorites (stub—implement later based on your favorites schema)
    if (effective.show === "favorites") {
      // TODO: replace with a view or EXISTS against notes_favorites
      // q = q.eq("is_favorite", true);
    }

    // pagination at the end (PostgREST combines fine)
    q = q.range(fromIdx, toIdx);

    // categories and subjects
    if (effective.subject?.length) {
      q = q.in("subjects.id", effective.subject);
    }
    if (effective.category?.length) {
      q = q.in("categories.id", effective.category);
    }

    // 6) Execute
    const { data, error, count } = await q;
    if (error) throw error;

    return new Response(
      JSON.stringify({
        data,
        meta: {
          count,
          page: effective.page,
          limit: effective.limit,
          sort: effective.sort,
          order: effective.order,
          from: gteISO,
          to: lteISO,
          // subject/category intentionally excluded (not applied)
        },
      }),
      { headers: { "Content-Type": "application/json" }, status: 200 },
    );
  } catch (err: any) {
    return new Response(JSON.stringify({ error: err.message ?? String(err) }), {
      headers: { "Content-Type": "application/json" },
      status: 400,
    });
  }
});
