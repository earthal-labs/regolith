# Your own domain

By default the site lives at its CloudFront address (`https://d1234abcd.cloudfront.net/`). To serve it at your own, for
example `https://maps.example.org/`:

1. **Get a certificate in us-east-1.** In AWS Certificate Manager, switch to US East (N. Virginia), whatever region your
   stack is in (CloudFront only uses certificates from there). Request a public certificate for `maps.example.org`, choose
   DNS validation, and add the CNAME record it shows to your DNS. Wait until it says _Issued_, then copy its ARN.
2. **Update the stack.** In CloudFormation, update the stack with the current template and set:
   - `DomainName`: `maps.example.org` (lower case, no `https://`, no slash)
   - `CertificateArn`: the ARN from step 1

   The stack refuses one without the other.

3. **Point your domain at CloudFront.** Add a `CNAME` record from `maps.example.org` to the `DistributionDomain` output. With
   Route 53 you can use an alias `A` and `AAAA` record instead, which also works for an apex domain (`example.org`).

The outputs (ViewerUrl, PortalUrl and the rest) then use your domain. The CloudFront address keeps working, so links already
shared don't break. Sign-in returns people to whichever address they started from: Cognito accepts both. If you use your own
sign-in provider (`SignIn=OIDC`), add the same five pages on your domain (`/`, `/index.html`, `/portal.html`, `/add.html`,
`/receipt.html`) to its allowed redirect URLs.

Notes:

- The certificate must cover the name exactly (or by a wildcard such as `*.example.org`), or CloudFront refuses the update.
- A domain can be attached to only one CloudFront distribution in all of AWS. Remove it from any old distribution first.
- To go back, clear both parameters and update the stack, then remove the DNS record.
