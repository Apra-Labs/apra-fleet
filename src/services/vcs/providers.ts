import { githubProvider } from './github.js';
import { bitbucketProvider } from './bitbucket.js';
import { azureDevOpsProvider } from './azure-devops.js';
import type { VcsProviderService } from './types.js';

/** The built-in VCS providers by name, shared by provision_vcs_auth and the renewal of live-secret sign-ins. */
export const vcsProviders: Record<string, VcsProviderService> = {
  'github': githubProvider,
  'bitbucket': bitbucketProvider,
  'azure-devops': azureDevOpsProvider,
};
