import { serveChannelWorker } from '@hh/plugin-sdk/channel-worker';
import { collectGmail, type GmailCollectionInput } from './collection.js';

serveChannelWorker((input, run) => collectGmail(input as GmailCollectionInput, run));
