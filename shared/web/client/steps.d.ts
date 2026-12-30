import type { Route } from "./index.js";

export function first(o: any, ...paths: string[]): any;
export function unreadable(o: any, what: string): never;
export function domainOf(value: unknown): string;

export interface WebResult { title?: string; url: string; snippet?: string; domain?: string; position?: number }
export function webSearch(o: { q: string; num?: number; country?: string; language?: string }): Route<WebResult[]>[];
export interface NewsItem { title?: string; url: string; source?: string; date?: string | number; snippet?: string }
export function news(o: { q: string; num?: number; country?: string; language?: string }): Route<NewsItem[]>[];
export function page(url: string, o?: { chars?: number }): Route<{ url: string; title?: string; description?: string; text: string }>[];
/** The link expires: download it right away. */
export function screenshot(url: string, o?: { width?: number }): Route<{ url: string }>[];
export interface Said { url?: string; title?: string; text?: string; author?: string; score?: number; date?: string | number }
export function redditSearch(q: string, o?: { num?: number }): Route<Said[]>[];
export function redditComments(url: string, o?: { num?: number }): Route<Said[]>[];
export function youtubeSearch(q: string, o?: { num?: number }): Route<Said[]>[];
export function youtubeComments(url: string, o?: { num?: number }): Route<Said[]>[];
export function linkedinPosts(q: string, o?: { num?: number }): Route<Said[]>[];
export function threadsPosts(q: string, o?: { num?: number }): Route<Said[]>[];
export function webPages(q: string, o?: { num?: number; chars?: number; exclude?: string[] }): Route<Said[]>[];
export interface Answer { answer: string; citations: Array<{ title?: string; url: string }> }
export function answer(question: string): Route<Answer>[];
export interface Place {
  name: string; category?: string; website?: string; domain?: string; phone?: string; address?: string; city?: string; region?: string;
  rating?: number; reviews?: number; url?: string;
}
export function maps(o: { query: string; location: string; limit?: number }): Route<Place[]>[];

export interface Company {
  name?: string; domain?: string; website?: string; linkedin?: string; industry?: string; description?: string; size?: string; employees?: number;
  founded?: number; city?: string; state?: string; country?: string; phone?: string; revenue?: number; revenueText?: string; funding?: number;
  stage?: string; technologies?: string[]; keywords?: string[]; apolloId?: string; growth6?: number; growth12?: number; growth24?: number; raw: any;
}
export function company(domain: string, o?: { full?: boolean }): Route<Company | null>[];
export interface FoundCompany extends Omit<Company, "raw"> {
  lastRound?: { date: string; stage?: string; usd?: number }; visits?: number; visitsGrowth?: number;
}
export interface NextPage { provider: string; page?: number; cursor?: string }
export interface CompanyPage { companies: FoundCompany[]; next: NextPage | null; total?: number }
export function findCompanies(o: { query: string; countries?: string[]; min?: number; max?: number; limit?: number; next?: NextPage | null }): Route<CompanyPage>[];
export function filterCompanies(o: { keywords?: string[]; sizes?: string[]; locations?: string[]; next?: NextPage | null }): Route<CompanyPage>[];
export function fundedCompanies(o: { since: string; countries?: string[]; page?: number }): Route<{ companies: Array<Partial<Company> & { domain: string; date?: string; usd?: number; title?: string; url?: string }>; more: boolean }>[];
export function newlyFunded(o: { domains: string[]; since: string }): Route<Array<{ domain: string; date?: string; title?: string; url?: string }>>[];
export interface LinkedinCompany {
  name: string; description?: string; tagline?: string; industry?: string; employees?: number; size?: string; followers?: number; founded?: number;
  headquarters?: string; website?: string; url: string;
}
export function linkedinCompany(url: string): Route<LinkedinCompany>[];
export function techStack(domain: string): Route<string[]>[];
export interface Round { date?: string; stage?: string; usd?: number; investors: string[]; valuation?: number; url?: string }
export function funding(domain: string): Route<Round[] | null>[];
export function siteVisits(domain: string): Route<{ visits: number; organic?: true } | null>[];
export function instagramProfile(handle: string): Route<{ username: string; followers: number; name?: string; following?: number; posts?: number; verified?: boolean; private?: boolean; business?: boolean; category?: string; website?: string }>[];
export function siteTraffic(domain: string): Route<{ keywords?: number; traffic?: number; trafficValue?: number; top3?: number; top10?: number; visits?: number; rank?: number } | null>[];
export interface Job { title: string; url?: string; city?: string; region?: string; date?: string }
export function jobs(o: { domain: string; days?: number; titles?: string[]; limit?: number }): Route<Job[]>[];
export function apolloJobs(id: string): Route<Job[]>[];

export interface Person {
  name: string; firstName?: string; lastName?: string; title?: string; seniority?: string; linkedin?: string; company?: string; domain?: string;
  industry?: string; companySize?: string | number; location?: string; started?: string;
}
export const LEVELS: string[];
export function findPeople(o: { domains?: string[]; titles?: string[]; levels?: string[]; countries?: string[]; sizes?: string[]; about?: string; startedWithin?: number; limit?: number }): Route<Person[]>[];
export function previewPeople(o: { domains?: string[]; titles?: string[]; countries?: string[]; limit?: number }): Route<Array<{ apolloId: string; firstName?: string; lastName?: string; title?: string; company?: string }>>[];
export interface Profile {
  firstName: string; lastName?: string; headline?: string; about?: string; location?: string; followers?: number; title?: string; company?: string;
  companyLinkedin?: string; started?: string; url: string; raw: any;
}
export function linkedinProfile(url: string): Route<Profile | null>[];

export type EmailStatus = "ok" | "catch_all" | "unknown" | "invalid" | "disposable";
export function verifyEmail(email: string): Route<EmailStatus>[];
export interface Who { firstName?: string; lastName?: string; name?: string; domain?: string; company?: string; linkedin?: string; apolloId?: string }
export interface FoundEmail { email: string; status?: EmailStatus; name?: string; title?: string; company?: string; domain?: string; linkedin?: string }
export type Finder = "anymailfinder" | "datalegion" | "outbound" | "hunter" | "apollo";
/** One finder's route, or null when it cannot use what is known about the person. */
export const EMAIL: Record<Finder, (p: Who) => Route<FoundEmail | null> | null>;
export function findEmail(p: Who, order?: Finder[]): Route<FoundEmail | null>[];
export function findPhone(p: Who): Route<{ phone: string; status?: string } | null>[];

export interface Speech { words: Array<{ word: string; start?: number; end?: number; speaker?: string }>; seconds: number; language?: string }
/** Speech word by word, times in seconds. `url` must be reachable for the providers; `seconds` is the recording's length. */
export function transcribe(o: { url: string; seconds: number; language?: string; speakers?: boolean; fillers?: boolean }): Route<Speech>[];
