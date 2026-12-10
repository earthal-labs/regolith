import { Aws, Fn } from "aws-cdk-lib";

/**
 * Log groups are named /regolith/<stack>/<part>, so each stack's logs sit together in the CloudWatch console instead
 * of under generated names.
 */
export function logGroupName(part: string): string {
  return Fn.join("/", ["/regolith", Aws.STACK_NAME, part]);
}
