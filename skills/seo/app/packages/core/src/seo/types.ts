export interface GeneratedArticle {
  title: string;
  meta_description: string;
  excerpt: string;
  markdown: string;
}

export interface CreateInput {
  slug: string;
  article: GeneratedArticle;
  /** The body as HTML (see ./markdown). */
  html: string;
  /** Addresses that may stay links: the call to action, a canonical article. */
  allowUrls: string[];
  /** false: a draft that only people signed in to the CMS see. true: on the site at once. */
  live: boolean;
}

/** A post as the CMS has it. */
export interface CmsPost {
  id: string;
  title: string;
  live: boolean;
  /** Its public address; null for a draft, or when the CMS does not know it. */
  url: string | null;
  /** The body in the CMS's own format, only used to notice that somebody changed it there. */
  body: string;
}

/** The body only: the title, the slug and whether it is live stay as they are. */
export interface UpdateContentInput {
  id: string;
  markdown: string;
  html: string;
  allowUrls: string[];
  live: boolean;
}

export interface CmsAdapter {
  readonly name: string;
  findBySlug(slug: string): Promise<CmsPost | null>;
  /** null when the post was deleted in the CMS. */
  get(id: string): Promise<CmsPost | null>;
  create(input: CreateInput): Promise<CmsPost>;
  updateContent(input: UpdateContentInput): Promise<void>;
  /** Puts a draft on the site, or takes a post off it and keeps it as a draft. */
  setLive(id: string, live: boolean): Promise<void>;
}
