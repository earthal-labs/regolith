// Custom resource: the key pair CloudFront signed cookies are signed with. Create makes an RSA key, keeps the private
// half in an SSM SecureString parameter (free, encrypted with the account's aws/ssm key) and returns the public half
// for the CloudFront key group. Update keeps the key. Delete removes the parameter, so nothing outlives the stack.
// Inline (no dependencies): Node's crypto and the AWS SDK that the Lambda runtime ships.
const { generateKeyPairSync, createPrivateKey, createPublicKey } = require("node:crypto");

/** SSM through the SDK the Lambda runtime ships; loaded lazily so tests can pass their own. */
function sdkParameters() {
  const { SSMClient, PutParameterCommand, GetParameterCommand, DeleteParameterCommand } = require("@aws-sdk/client-ssm");
  const ssm = new SSMClient({});
  return {
    get: async (name) => (await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }))).Parameter.Value,
    put: (input) => ssm.send(new PutParameterCommand(input)),
    remove: (name) => ssm.send(new DeleteParameterCommand({ Name: name })),
  };
}

async function send(event, status, data, reason) {
  const body = JSON.stringify({
    Status: status,
    Reason: (reason || "See the function's log").slice(0, 400),
    PhysicalResourceId: event.ResourceProperties.ParameterName,
    StackId: event.StackId,
    RequestId: event.RequestId,
    LogicalResourceId: event.LogicalResourceId,
    Data: data,
  });
  await fetch(event.ResponseURL, { method: "PUT", body, headers: { "content-type": "", "content-length": String(Buffer.byteLength(body)) } });
}

async function publicKeyFor(params, name, create) {
  if (!create) {
    try {
      return createPublicKey(createPrivateKey(await params.get(name))).export({ type: "spki", format: "pem" });
    } catch (e) {
      if (e.name !== "ParameterNotFound") throw e;
    }
  }
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  await params.put({
    Name: name,
    Type: "SecureString",
    Overwrite: true,
    Description: "Regolith: private key for CloudFront signed cookies (restricted datasets)",
    Value: privateKey.export({ type: "pkcs8", format: "pem" }),
  });
  return publicKey.export({ type: "spki", format: "pem" });
}

// Not a default argument: the Lambda runtime passes a third argument (a callback) to every handler.
exports.handler = (event) => handle(event);

async function handle(event, params) {
  const name = event.ResourceProperties.ParameterName;
  try {
    // Inside the try: CloudFormation must always get an answer, or the stack waits an hour.
    params ??= sdkParameters();
    if (event.RequestType === "Delete") {
      await params.remove(name).catch((e) => {
        if (e.name !== "ParameterNotFound") throw e;
      });
      return await send(event, "SUCCESS", {});
    }
    const pem = await publicKeyFor(params, name, event.RequestType === "Create");
    await send(event, "SUCCESS", { PublicKey: pem });
  } catch (e) {
    console.error(e);
    await send(event, "FAILED", {}, String(e && e.message));
  }
}
exports.handle = handle;
