import { aws_iam as iam, aws_logs as logs } from "aws-cdk-lib";

/**
 * Lets a function write to its own log group and nothing more. The stock Lambda policy also allows
 * logs:CreateLogGroup, and a function that runs while the stack is deleted (the custom resources clean up then) can
 * still be logging after CloudFormation has removed its group: Lambda then makes the group again, outside the stack,
 * and it is never deleted. Without that right the late lines are dropped instead.
 */
export function logsToOwnGroupOnly(role: iam.IRole | undefined, logGroup: logs.ILogGroup): void {
  const cfnRole = role?.node.defaultChild;
  if (!(cfnRole instanceof iam.CfnRole)) throw new Error("logsToOwnGroupOnly needs a role made in this stack");
  cfnRole.addPropertyDeletionOverride("ManagedPolicyArns");
  role!.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ["logs:CreateLogStream", "logs:PutLogEvents"], resources: [logGroup.logGroupArn] }));
}
