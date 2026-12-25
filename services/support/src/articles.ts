// Help-centre articles: every edit is a new version that never changes, and one of them is published.
// Leads write them; the storefront and ai read what is published. An article without a merchant is shared
// by the tenant's stores, and a store's own article with the same address replaces it there.
import type { Tx } from "@commerceos/runtime";
import { constraintOf } from "@commerceos/runtime";
import { requireLead } from "./access.js";
import * as events from "./events.js";
import type { Trace } from "./events.js";
import { actorOf, conflict, notFound, unprocessable, type Principal } from "./model.js";
import { redact } from "./redactor.js";
import type { ArticleText, NewArticle } from "./schemas.js";

export interface Article {
  id: string;
  merchant_id: string | null;
  locale: string;
  slug: string;
  category: string;
  status: "draft" | "published" | "archived";
  published_version: number | null;
  updated_at: Date;
}

const ARTICLE = `id::text, merchant_id::text, locale, slug, category, status, published_version, updated_at`;

async function lockArticle(tx: Tx, p: Principal, id: string): Promise<Article> {
  // Read first: the lock needs the right to write, and without it the row would look missing.
  const seen = await tx.query<Article>(`SELECT ${ARTICLE} FROM articles WHERE id = $1::uuid`, [id]);
  if (seen.rows[0] === undefined) {
    throw notFound("article");
  }
  await requireLead(tx, p, seen.rows[0].merchant_id);
  return (await tx.query<Article>(`SELECT ${ARTICLE} FROM articles WHERE id = $1::uuid FOR UPDATE`, [id])).rows[0] as Article;
}

/** An article is public: a card number or a secret in it is a mistake to report, not to hide. */
function requireClean(a: ArticleText): void {
  if (redact(a.title).count > 0 || redact(a.body).count > 0) {
    throw unprocessable("sensitive_text", "the article holds something that looks like a card number or a secret");
  }
}

const addVersion = (tx: Tx, id: string, version: number, a: ArticleText, by: string) =>
  tx.query(
    `INSERT INTO article_versions (tenant_id, article_id, version, title, body, created_by) VALUES (app_current_tenant(), $1::uuid, $2, $3, $4, $5::uuid)`,
    [id, version, a.title, a.body, by],
  );

const audit = (tx: Tx, tr: Trace, p: Principal, a: Pick<Article, "id" | "merchant_id">, what: string, details: Record<string, unknown> = {}) =>
  events.audit(tx, tr, a.merchant_id, actorOf(p), { action: `article.${what}`, subjectType: "article", subjectID: a.id, details });

export async function createArticle(tx: Tx, tr: Trace, p: Principal, a: NewArticle): Promise<Article & { version: number }> {
  await requireLead(tx, p, a.merchant_id);
  requireClean(a);
  try {
    const res = await tx.query<Article>(
      `INSERT INTO articles (tenant_id, merchant_id, locale, slug, category) VALUES (app_current_tenant(), $1::uuid, $2, $3, $4) RETURNING ${ARTICLE}`,
      [a.merchant_id, a.locale, a.slug, a.category],
    );
    const article = res.rows[0] as Article;
    await addVersion(tx, article.id, 1, a, p.id);
    await audit(tx, tr, p, article, "created");
    return { ...article, version: 1 };
  } catch (err) {
    if (constraintOf(err).startsWith("articles_")) {
      throw conflict("slug_taken", "an article with this locale and slug exists");
    }
    throw err;
  }
}

/** A new version of the text. What is published stays published until somebody publishes the new one. */
export async function editArticle(tx: Tx, tr: Trace, p: Principal, id: string, a: ArticleText): Promise<Article & { version: number }> {
  const article = await lockArticle(tx, p, id);
  requireClean(a);
  const last = await tx.query<{ v: number }>(`SELECT max(version) AS v FROM article_versions WHERE article_id = $1::uuid`, [id]);
  const version = (last.rows[0]?.v ?? 0) + 1;
  await addVersion(tx, id, version, a, p.id);
  await audit(tx, tr, p, article, "edited", { version });
  return { ...article, version };
}

export async function publishArticle(tx: Tx, tr: Trace, p: Principal, id: string, version: number): Promise<Article> {
  await lockArticle(tx, p, id);
  const exists = await tx.query(`SELECT 1 FROM article_versions WHERE article_id = $1::uuid AND version = $2`, [id, version]);
  if (exists.rowCount === 0) {
    throw notFound("version of this article");
  }
  const res = await tx.query<Article>(`UPDATE articles SET status = 'published', published_version = $2, updated_at = now() WHERE id = $1::uuid RETURNING ${ARTICLE}`, [id, version]);
  const article = res.rows[0] as Article;
  await audit(tx, tr, p, article, "published", { version });
  return article;
}

export async function archiveArticle(tx: Tx, tr: Trace, p: Principal, id: string): Promise<Article> {
  await lockArticle(tx, p, id);
  const res = await tx.query<Article>(`UPDATE articles SET status = 'archived', published_version = NULL, updated_at = now() WHERE id = $1::uuid RETURNING ${ARTICLE}`, [id]);
  const article = res.rows[0] as Article;
  await audit(tx, tr, p, article, "archived");
  return article;
}

/** For staff: every status, newest change first. */
export async function listArticles(tx: Tx, merchantID: string, limit: number): Promise<Article[]> {
  return (await tx.query<Article>(`SELECT ${ARTICLE} FROM articles WHERE merchant_id = $1::uuid OR merchant_id IS NULL ORDER BY updated_at DESC, id LIMIT $2`, [merchantID, limit])).rows;
}

export async function articleWithVersions(tx: Tx, id: string): Promise<unknown> {
  const a = (await tx.query<Article>(`SELECT ${ARTICLE} FROM articles WHERE id = $1::uuid`, [id])).rows[0];
  if (a === undefined) {
    throw notFound("article");
  }
  const versions = await tx.query(`SELECT version, title, body, created_by::text, created_at FROM article_versions WHERE article_id = $1::uuid ORDER BY version DESC LIMIT 100`, [id]);
  return { ...a, versions: versions.rows };
}

/** What a merchant's store shows: its own published articles, and the shared ones it has not replaced. */
const PUBLISHED = `
  SELECT DISTINCT ON (a.slug) a.id::text, a.slug, a.locale, a.category, v.version, v.title, v.body, v.created_at AS updated_at
    FROM articles a JOIN article_versions v ON v.tenant_id = a.tenant_id AND v.article_id = a.id AND v.version = a.published_version
   WHERE a.status = 'published' AND a.locale = $2 AND (a.merchant_id = $1::uuid OR a.merchant_id IS NULL)
   ORDER BY a.slug, a.merchant_id IS NULL`;

export interface PublishedArticle {
  id: string;
  slug: string;
  locale: string;
  category: string;
  version: number;
  title: string;
  body: string;
  updated_at: Date;
}

/** Without words: by category and title. With words: every one must occur, the best match first. */
export async function searchArticles(tx: Tx, merchantID: string, locale: string, q: string | undefined, limit: number): Promise<PublishedArticle[]> {
  const cols = `id, slug, locale, category, version, title, body, updated_at`;
  const res =
    q === undefined
      ? await tx.query<PublishedArticle>(`SELECT ${cols} FROM (${PUBLISHED}) p ORDER BY category, title, id LIMIT $3`, [merchantID, locale, limit])
      : await tx.query<PublishedArticle>(
          `SELECT ${cols} FROM (${PUBLISHED}) p, websearch_to_tsquery('simple', $4) q,
             LATERAL (SELECT setweight(to_tsvector('simple', p.title), 'A') || setweight(to_tsvector('simple', p.body), 'B') AS words OFFSET 0) s
            WHERE s.words @@ q ORDER BY ts_rank(s.words, q) DESC, id LIMIT $3`,
          [merchantID, locale, limit, q],
        );
  return res.rows;
}

export async function publishedArticle(tx: Tx, merchantID: string, locale: string, slug: string): Promise<PublishedArticle> {
  const res = await tx.query<PublishedArticle>(`SELECT id, slug, locale, category, version, title, body, updated_at FROM (${PUBLISHED}) p WHERE slug = $3`, [merchantID, locale, slug]);
  if (res.rows[0] === undefined) {
    throw notFound("article");
  }
  return res.rows[0];
}
