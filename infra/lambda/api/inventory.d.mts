// Types for inventory.mjs, which stays plain JavaScript so the API function can bundle it as is.
export interface Component {
  id: string;
  title: string;
  summary: string;
}
export interface ResourceNote {
  prefix: string;
  type: string;
  component: string;
  title: string;
  purpose: string;
  cost: string;
  onDelete?: string;
  when?: string;
}
export interface AlsoNote {
  component: string;
  title: string;
  purpose: string;
  cost: string;
}
export declare const COMPONENTS: readonly Component[];
export declare const RESOURCES: ResourceNote[];
export declare const ALSO: AlsoNote[];
export declare function describeResource(logicalId: string, type: string): ResourceNote | undefined;
