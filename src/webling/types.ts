/** A raw object as returned by the Webling API. */
export interface WeblingObject {
  id: number;
  type: string;
  meta?: {
    created?: string | null;
    createuser?: { label?: string; type?: string; id?: number };
    lastmodified?: string | null;
    lastmodifieduser?: { label?: string; type?: string; id?: number };
    [key: string]: unknown;
  };
  readonly?: boolean;
  properties: Record<string, unknown>;
  parents?: number[];
  children?: Record<string, number[]>;
  links?: Record<string, unknown[]>;
}

export interface ListIdsResponse {
  objects: number[];
  roots?: number[];
}

export interface PropertyDefinition {
  id: number;
  datatype: string;
  category?: number;
  order?: number;
  /** Semantic hint such as "firstname", "birthday", "email". */
  type?: string;
  /** Allowed values for enum / multienum. */
  values?: string[];
  [key: string]: unknown;
}

export interface TypeDefinition {
  label?: string[];
  ordered?: boolean;
  properties: Record<string, PropertyDefinition>;
  children?: Record<string, string> | unknown[];
  parents?: string | string[] | unknown[];
  links?: Record<string, string> | unknown[];
  categories?: Record<string, string> | unknown[];
  [key: string]: unknown;
}

export type Definitions = Record<string, TypeDefinition>;

export interface CurrentUser {
  id: number;
  name: string;
  type: "apikey" | "user" | "member" | string;
}

export interface ReplicateResponse {
  revision: number;
  version?: number | string;
  objects?: Record<string, number[]>;
  deleted?: number[];
  definitions?: string[];
  quota?: boolean;
  subscription?: boolean;
  [key: string]: unknown;
}

/** Body of POST / PUT requests. Links map a link type to the full list of linked IDs. */
export interface WriteBody {
  properties?: Record<string, unknown>;
  parents?: (number | string)[];
  links?: Record<string, (number | string)[]>;
}

export interface TransactionOperation {
  method: "POST" | "PUT" | "DELETE";
  /** Path without /api/1/, e.g. "member" or "member/504". */
  url: string;
  body?: WriteBody;
  /** Lets later operations refer to this result as "{{name}}". */
  name?: string;
}

export interface TransactionResult {
  code: number;
  body?: unknown;
  revision?: number;
  name?: string;
}

export interface ListOptions {
  filter?: string;
  order?: string;
  page?: number;
  perPage?: number;
}
