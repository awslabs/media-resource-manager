// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import { Construct } from 'constructs';

/**
 * The user attributes users may change themselves through the app client
 * (its WriteAttributes). Every function that updates the app client sets
 * WriteAttributes to this list: preserve-saml-providers and cors-updater
 * (ENFORCED_WRITE_ATTRIBUTES), and scripts/user-pool-client-update.js for
 * the SAML setup scripts.
 */
export const CLIENT_WRITE_ATTRIBUTES = ['email', 'family_name', 'given_name'];

export interface AuthConstructProps {
  pascalCaseName: string;
  acronym: string;
  productName?: string;
  encryptionKey?: kms.IKey;
  /**
   * When `false`, skip creation of ALL Cognito CDK resources: User Pool,
   * User Pool Client, User Pool Domain, Identity Pool, authenticated IAM
   * role, pre-token-generation trigger, PreserveSamlProviders custom
   * resource, custom message trigger, and Cognito SSM parameters (and the
   * Frontend stack's AdminSetup custom resource).
   * Only the LDAP layer is created. Defaults to `true` — today's behavior.
   *
   * Required for deployments in AWS accounts that deny `cognito-idp:*` or
   * `cognito-identity:*` via a service control policy.
   */
  useCognitoAuth?: boolean;
  adminGroupName?: string;
  frontendUrl?: string;
  adminEmails?: string;
  /** Optional: ARN of an external SSO User Pool to import instead of creating one */
  ssoUserPoolArn?: string;
  /** Optional: Client ID of the external SSO User Pool */
  ssoUserPoolClientId?: string;
  /** Optional: Domain URL of the external SSO User Pool */
  ssoUserPoolDomain?: string;
}

/** Cognito admin groups and users for the Frontend stack's AdminSetup custom resource to create. */
export interface AdminSetupConfig {
  groups: string[];
  emails: string[];
}

export class AuthConstruct extends Construct {
  public readonly ldapLayer: lambda.LayerVersion;
  /**
   * Admin groups and users to create. Set only for a local Cognito User Pool
   * with at least one group or email.
   */
  public readonly adminSetup?: AdminSetupConfig;
  /** User Pool. Undefined when `useCognitoAuth=false`. */
  public readonly userPool?: cognito.IUserPool;
  /** User Pool Client. Undefined when `useCognitoAuth=false`. */
  public readonly userPoolClient?: cognito.IUserPoolClient;
  /** User Pool Domain. Undefined when `useCognitoAuth=false` OR when using an external SSO pool. */
  public readonly userPoolDomain: cognito.UserPoolDomain | undefined;
  /** Identity Pool. Undefined when `useCognitoAuth=false`. */
  public readonly identityPool?: cognito.CfnIdentityPool;
  /** Authenticated IAM role for the Identity Pool. Undefined when `useCognitoAuth=false`. */
  public readonly authenticatedRole?: iam.Role;
  /** True when using an externally-managed SSO User Pool. Always false when `useCognitoAuth=false`. */
  public readonly isExternalSsoPool: boolean;

  constructor(scope: Construct, id: string, props: AuthConstructProps) {
    super(scope, id);

    // ─── LDAP layer is always created (needed for workstation authentication) ─
    // Shared LDAP client library, used by the ldap-auth Lambda regardless of
    // whether Cognito is present.
    this.ldapLayer = new lambda.LayerVersion(this, 'LdapLayer', {
      code: lambda.Code.fromAsset('layers/ldap'),
      compatibleRuntimes: [lambda.Runtime.NODEJS_22_X],
      description: 'LDAP client library for authentication',
    });

    new ssm.StringParameter(this, 'LdapLayerArnParameter', {
      parameterName: `/${props.pascalCaseName}/Auth/LdapLayerArn`,
      stringValue: this.ldapLayer.layerVersionArn,
      description: 'LDAP Layer ARN for workstation authentication'
    });

    // ─── Early return in LDAP-only mode ──────────────────────────────────────
    // When useCognitoAuth is explicitly false, no Cognito CDK resources are
    // created. This is the required path for accounts under a Cognito-deny
    // SCP. All authentication flows through /auth/ldap and the JWT authorizer
    // routes LDAP-issued tokens through its HS256 path (see jwt-authorizer).
    if (props.useCognitoAuth === false) {
      this.isExternalSsoPool = false;
      // No User Pool, no Identity Pool, no CFN custom resources, no Cognito
      // SSM parameters. Downstream stacks handle these fields being undefined
      // via optional chaining and the `if (props.authenticatedRoleArn)`
      // guard in storage-stack.ts.
      return;
    }

    // ─── Cognito path (default) ──────────────────────────────────────────────
    const useExternalSso = !!(props.ssoUserPoolArn && props.ssoUserPoolClientId);
    this.isExternalSsoPool = useExternalSso;

    if (useExternalSso) {
      // ─── Import external SSO User Pool ───────────────────────────────────
      // The customer (e.g., AMC Networks) creates a Cognito User Pool with
      // Entra ID SAML integration via their own CloudFormation stack, then
      // hands us the ARN and Client ID to import here.
      this.userPool = cognito.UserPool.fromUserPoolArn(this, 'ImportedUserPool', props.ssoUserPoolArn!);
      
      this.userPoolClient = cognito.UserPoolClient.fromUserPoolClientId(
        this, 'ImportedUserPoolClient', props.ssoUserPoolClientId!
      );

      // No domain created — it's managed externally
      this.userPoolDomain = undefined;

      // Store the SSO domain in SSM — use the same logical ID as the local pool path
      // ('CognitoDomainParameter') so CloudFormation treats this as an update to the
      // existing resource rather than a new one conflicting with the same SSM path.
      if (props.ssoUserPoolDomain) {
        new ssm.StringParameter(this, 'CognitoDomainParameter', {
          parameterName: `/${props.pascalCaseName}/Auth/CognitoDomain`,
          stringValue: props.ssoUserPoolDomain,
          description: 'External SSO Cognito Domain URL',
        });
      }

      // Store Cognito values in SSM parameters — same logical IDs as the local pool path
      new ssm.StringParameter(this, 'UserPoolIdParameter', {
        parameterName: `/${props.pascalCaseName}/Auth/UserPoolId`,
        stringValue: this.userPool.userPoolId,
        description: 'Cognito User Pool ID (external SSO)',
      });

      new ssm.StringParameter(this, 'UserPoolClientIdParameter', {
        parameterName: `/${props.pascalCaseName}/Auth/UserPoolClientId`,
        stringValue: props.ssoUserPoolClientId!,
        description: 'Cognito User Pool Client ID (external SSO)',
      });

      // Identity Pool still created locally — it provides AWS credentials for S3 access
      this.identityPool = new cognito.CfnIdentityPool(this, 'IdentityPool', {
        identityPoolName: `${props.acronym}IdentityPool`,
        allowUnauthenticatedIdentities: false,
        cognitoIdentityProviders: [{
          clientId: props.ssoUserPoolClientId!,
          providerName: `cognito-idp.${cdk.Stack.of(this).region}.amazonaws.com/${this.userPool.userPoolId}`,
        }],
      });

      // IAM role for authenticated users
      this.authenticatedRole = new iam.Role(this, 'AuthenticatedRole', {
        roleName: `${props.acronym}-Cognito-Authenticated-Role`,
        assumedBy: new iam.FederatedPrincipal(
          'cognito-identity.amazonaws.com',
          {
            StringEquals: {
              'cognito-identity.amazonaws.com:aud': this.identityPool.ref,
            },
            'ForAnyValue:StringLike': {
              'cognito-identity.amazonaws.com:amr': 'authenticated',
            },
          },
          'sts:AssumeRoleWithWebIdentity'
        ),
        description: 'Role for authenticated Cognito users to access AWS services',
      });

      // Attach the authenticated role to the identity pool
      new cognito.CfnIdentityPoolRoleAttachment(this, 'IdentityPoolRoleAttachment', {
        identityPoolId: this.identityPool.ref,
        roles: {
          authenticated: this.authenticatedRole.roleArn,
        },
      });

      // Store Identity Pool ID in SSM
      new ssm.StringParameter(this, 'IdentityPoolIdParameter', {
        parameterName: `/${props.pascalCaseName}/Auth/IdentityPoolId`,
        stringValue: this.identityPool.ref,
        description: 'Cognito Identity Pool ID for direct AWS service access',
      });

      // LDAP Layer is created unconditionally at the top of this constructor.

      return; // Skip the rest — no local pool creation needed
    }

    // ─── Create local Cognito User Pool (default behavior) ─────────────────

    // Use placeholder URLs for initial deployment - the PreserveSamlProviders Lambda
    // will read the actual frontend URL from SSM at runtime and update the client
    const placeholderUrl = 'https://placeholder.cloudfront.net';
    const callbackUrls = [placeholderUrl, `${placeholderUrl}/`, 'http://localhost:3000', 'http://localhost:3000/'];
    const logoutUrls = [placeholderUrl, `${placeholderUrl}/`, 'http://localhost:3000', 'http://localhost:3000/'];

    // Define custom attributes.
    // NOTE: Cognito does not allow removing or modifying existing custom attributes.
    // All attributes that have ever been added to this User Pool must remain here,
    // even if they are no longer actively used, or CDK will fail with:
    // "Existing schema attributes cannot be modified or deleted."
    const customAttributes: { [key: string]: cognito.ICustomAttribute } = {
      department: new cognito.StringAttribute({ mutable: true }),
      isAdmin: new cognito.StringAttribute({ mutable: true }),
      groups: new cognito.StringAttribute({ mutable: true }),
      posix: new cognito.StringAttribute({ mutable: true }),
      ldap: new cognito.StringAttribute({ mutable: true }),
    };

    // Cognito User Pool for SAML authentication
    // The CustomMessage trigger below replaces this invite with one that
    // carries the login URL from SSM. This template is its fallback, used
    // only while that URL isn't set or can't be read.
    const displayName = props.productName || props.pascalCaseName;
    const loginLine = props.frontendUrl
      ? `<strong>Login URL:</strong> <a href="${props.frontendUrl}">${props.frontendUrl}</a><br/>`
      : `<strong>Login URL:</strong> ask your administrator for the ${displayName} web address<br/>`;
    this.userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: `${props.acronym}-UserPool`,
      signInAliases: { email: true },
      standardAttributes: {
        email: { required: true, mutable: true },
        givenName: { required: true, mutable: true },
        familyName: { required: true, mutable: true },
      },
      customAttributes,
      // A changed email takes effect only after the user confirms the code
      // sent to the new address; until then the verified one stays in the
      // tokens. Native users are known by their email (jwt-authorizer). An
      // in-place pool update (UserAttributeUpdateSettings).
      keepOriginal: { email: true },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      userInvitation: {
        emailSubject: `You're invited to ${displayName}`,
        emailBody: `<p>Hello,</p>
<p>You have been granted access to <strong>${displayName}</strong>.</p>
<p>${loginLine}
<strong>Username:</strong> {username}<br/>
<strong>Temporary Password:</strong> {####}</p>
<p>You will be prompted to set a new password on first login.</p>`,
      },
    });

    // Pre Token Generation Lambda trigger
    // Maps SAML group claims (from custom:groups attribute) into cognito:groups
    // so the frontend can check group membership for admin access using display names
    const preTokenGenerationFn = new lambda.Function(this, 'PreTokenGenerationFunction', {
      functionName: `${props.acronym.toLowerCase()}-pre-token-generation`,
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromAsset('lambda/pre-token-generation'),
      timeout: cdk.Duration.seconds(5),
      reservedConcurrentExecutions: 10,
      environmentEncryption: props.encryptionKey,
    });

    (this.userPool as cognito.UserPool).addTrigger(cognito.UserPoolOperation.PRE_TOKEN_GENERATION, preTokenGenerationFn);

    // Custom Message trigger: builds the AdminCreateUser invite with the login
    // URL from SSM at send time. The URL isn't known when the pool is created
    // (the CloudFront distribution comes later, in the Frontend stack), and
    // changing the pool's template with UpdateUserPool would reset the
    // trigger configuration, since that call replaces every setting (#8).
    const frontendUrlParamName = `/${props.pascalCaseName}/Frontend/Url`;
    const customMessageFn = new lambda.Function(this, 'CustomMessageFunction', {
      functionName: `${props.acronym.toLowerCase()}-cognito-custom-message`,
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromAsset('lambda/cognito-custom-message'),
      timeout: cdk.Duration.seconds(5),
      reservedConcurrentExecutions: 5,
      environmentEncryption: props.encryptionKey,
      environment: {
        FRONTEND_URL_PARAM_NAME: frontendUrlParamName,
        PRODUCT_NAME: displayName,
      },
    });
    customMessageFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameter'],
      resources: [`arn:aws:ssm:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:parameter${frontendUrlParamName}`],
    }));
    (this.userPool as cognito.UserPool).addTrigger(cognito.UserPoolOperation.CUSTOM_MESSAGE, customMessageFn);

    // Configure supported identity providers
    const supportedIdentityProviders: cognito.UserPoolClientIdentityProvider[] = [
      cognito.UserPoolClientIdentityProvider.COGNITO,
    ];

    // Restrict what end-user access tokens can mutate via UpdateUserAttributes.
    // Custom attributes (isAdmin, groups, posix, ldap, department) are privileged
    // claims managed by admin operations (AdminUpdateUserAttributes with IAM) or
    // SAML attribute mapping only, never by end-user self-write. Without this
    // restriction, any authenticated user can self-elevate to admin by writing
    // their own custom:isAdmin, custom:groups, or custom:department claim.
    //
    // SAML attribute mapping bypasses client-level writeAttributes, so federated
    // customers whose IdP maps to custom:groups continue to work unchanged.
    // Backend Lambdas that call AdminUpdateUserAttributes with IAM credentials
    // (e.g. user provisioning, group management) are also unaffected.
    const writeAttributes = new cognito.ClientAttributes().withStandardAttributes({
      email: true,
      givenName: true,
      familyName: true,
    });

    this.userPoolClient = new cognito.UserPoolClient(this, 'UserPoolClient', {
      userPool: this.userPool,
      generateSecret: false,
      authFlows: { userSrp: true, adminUserPassword: true, userPassword: true },
      supportedIdentityProviders,
      writeAttributes,
      // A sign-in lasts at most 12 hours, the same cap as AD sign-ins
      // (SESSION_MAX_SECONDS in lambda/ldap-auth). ID and access tokens keep
      // the Cognito default of 1 hour.
      refreshTokenValidity: cdk.Duration.hours(12),
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.EMAIL, cognito.OAuthScope.OPENID, cognito.OAuthScope.PROFILE],
        callbackUrls: callbackUrls,
        logoutUrls: logoutUrls,
      },
    });

    // The prefix must stay exactly as on existing installs (a new one replaces
    // the Cognito domain), so it needs the account at synth time. Without it
    // the account is a token, and its substring is not a valid prefix (#156).
    const account = cdk.Stack.of(this).account;
    if (cdk.Token.isUnresolved(account)) {
      throw new Error(
        'The AWS account is unknown, so the Cognito domain prefix cannot be built. '
        + 'Set AWS credentials, or set CDK_DEFAULT_ACCOUNT to synthesize without credentials.');
    }
    this.userPoolDomain = new cognito.UserPoolDomain(this, 'UserPoolDomain', {
      userPool: this.userPool,
      cognitoDomain: { domainPrefix: `${props.acronym.toLowerCase()}-${account.substring(0,8)}` },
    });

    // Cognito Identity Pool for direct AWS service access (S3 Storage Browser, S3 Watchfolder app)
    // This allows authenticated users to get temporary AWS credentials scoped to specific resources
    this.identityPool = new cognito.CfnIdentityPool(this, 'IdentityPool', {
      identityPoolName: `${props.acronym}IdentityPool`,
      allowUnauthenticatedIdentities: false,
      cognitoIdentityProviders: [{
        clientId: this.userPoolClient.userPoolClientId,
        providerName: this.userPool.userPoolProviderName,
      }],
    });

    // IAM role for authenticated users - grants access to media bucket
    // The actual S3 bucket permissions will be added by the storage stack
    this.authenticatedRole = new iam.Role(this, 'AuthenticatedRole', {
      roleName: `${props.acronym}-Cognito-Authenticated-Role`,
      assumedBy: new iam.FederatedPrincipal(
        'cognito-identity.amazonaws.com',
        {
          StringEquals: {
            'cognito-identity.amazonaws.com:aud': this.identityPool.ref,
          },
          'ForAnyValue:StringLike': {
            'cognito-identity.amazonaws.com:amr': 'authenticated',
          },
        },
        'sts:AssumeRoleWithWebIdentity'
      ),
      description: 'Role for authenticated Cognito users to access AWS services',
    });

    // Attach the authenticated role to the identity pool
    new cognito.CfnIdentityPoolRoleAttachment(this, 'IdentityPoolRoleAttachment', {
      identityPoolId: this.identityPool.ref,
      roles: {
        authenticated: this.authenticatedRole.roleArn,
      },
    });

    // Store Identity Pool ID in SSM for frontend config and S3 Watchfolder app
    new ssm.StringParameter(this, 'IdentityPoolIdParameter', {
      parameterName: `/${props.pascalCaseName}/Auth/IdentityPoolId`,
      stringValue: this.identityPool.ref,
      description: 'Cognito Identity Pool ID for direct AWS service access',
    });

    // Custom Resource to preserve SAML identity providers after deployment
    // SAML providers (Okta, IdentityCenter) are created via CLI scripts, but CDK
    // resets supportedIdentityProviders to just COGNITO. This custom resource
    // lists existing providers and updates the client to include them.
    // It also reads the frontend URL from SSM to set correct callback URLs.

    const preserveSamlProvidersLambda = new lambda.Function(this, 'PreserveSamlProvidersLambda', {
      functionName: `${props.acronym.toLowerCase()}-preserve-saml-providers`,
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromAsset('lambda/preserve-saml-providers'),
      timeout: cdk.Duration.seconds(30),
      reservedConcurrentExecutions: 5,
      environmentEncryption: props.encryptionKey,
      environment: {
        USER_POOL_ID: this.userPool.userPoolId,
        CLIENT_ID: this.userPoolClient.userPoolClientId,
        FRONTEND_URL_PARAM_NAME: frontendUrlParamName,
        // Desired WriteAttributes for the User Pool Client. The preserve
        // custom resource enforces this on every deploy, self-healing any
        // prior drift caused by earlier full-replace UpdateUserPoolClient
        // calls. Must stay in sync with the writeAttributes: field on the
        // UserPoolClient construct above.
        ENFORCED_WRITE_ATTRIBUTES: CLIENT_WRITE_ATTRIBUTES.join(','),
      },
    });

    preserveSamlProvidersLambda.addToRolePolicy(new iam.PolicyStatement({
      actions: [
        'cognito-idp:ListIdentityProviders',
        'cognito-idp:DescribeUserPoolClient',
        'cognito-idp:UpdateUserPoolClient',
      ],
      resources: [
        this.userPool.userPoolArn,
        `${this.userPool.userPoolArn}/client/*`,
      ],
    }));
    
    // Allow Lambda to read the frontend URL from SSM
    preserveSamlProvidersLambda.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameter'],
      resources: [`arn:aws:ssm:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:parameter${frontendUrlParamName}`],
    }));

    const preserveSamlProviders = new cdk.CustomResource(this, 'PreserveSamlProviders', {
      serviceToken: preserveSamlProvidersLambda.functionArn,
      properties: {
        // Force update on each deployment to preserve SAML providers that CDK resets
        Timestamp: Date.now().toString(),
      },
    });
    preserveSamlProviders.node.addDependency(this.userPoolClient);

    // Store Cognito values in SSM parameters
    new ssm.StringParameter(this, 'UserPoolIdParameter', {
      parameterName: `/${props.pascalCaseName}/Auth/UserPoolId`,
      stringValue: this.userPool.userPoolId,
      description: 'Cognito User Pool ID'
    });

    new ssm.StringParameter(this, 'UserPoolClientIdParameter', {
      parameterName: `/${props.pascalCaseName}/Auth/UserPoolClientId`,
      stringValue: this.userPoolClient.userPoolClientId,
      description: 'Cognito User Pool Client ID'
    });

    new ssm.StringParameter(this, 'CognitoDomainParameter', {
      parameterName: `/${props.pascalCaseName}/Auth/CognitoDomain`,
      stringValue: `https://${this.userPoolDomain.domainName}.auth.${cdk.Stack.of(this).region}.amazoncognito.com`,
      description: 'Cognito Domain URL'
    });

    // Note: Okta SAML Identity Provider created manually via CLI

    // LDAP Layer is created unconditionally at the top of this constructor.

    // Auto-create admin group(s) and initial admin users in Cognito User Pool
    // AdminGroupName can be comma-separated (e.g., "MRM-Admins,14b814d8-...,us-east-1_xxx_Okta")
    // Only create groups that look like simple Cognito group names.
    // Skip UUIDs (Identity Center group IDs) and IdP-prefixed names (federated groups).
    // AdminEmails creates Cognito users and adds them to the first admin group.
    // Uses a custom resource — idempotent (skips existing groups and users).
    const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
    const isIdpPrefixed = (s: string) => /^[a-z]+-[a-z0-9]+_[a-zA-Z0-9]+_/.test(s);

    const allGroups = (props.adminGroupName || '').split(',').map(g => g.trim()).filter(g => g);
    const cognitoGroups = allGroups.filter(g => !isUuid(g) && !isIdpPrefixed(g));
    const adminEmails = (props.adminEmails || '').split(',').map(e => e.trim()).filter(e => e);

    // The groups and users are created by the Frontend stack (AdminSetup in
    // lib/frontend-stack.ts), after it writes the real login URL to SSM, so
    // the first invites carry that URL (#8, #20).
    if (cognitoGroups.length > 0 || adminEmails.length > 0) {
      this.adminSetup = { groups: cognitoGroups, emails: adminEmails };
    }

    // Self sign-up is off, so with no AdminEmails nobody can sign in until an
    // administrator creates a user. SAML-only installs don't need any (#20).
    if (adminEmails.length === 0) {
      cdk.Annotations.of(this).addWarningV2('mrm:auth:no-admin-emails',
        'AdminEmails is empty, so no Cognito user is created and nobody can sign in to the web UI with a ' +
        'username and password. Set AdminEmails and redeploy, or create a user with the commands in the ' +
        'Frontend stack output AdminOnboardingCommands. Ignore this if every user signs in through SAML.');
    }
  }
}
