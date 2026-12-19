import type { HttpPublisherOptions } from './HttpSocialPublisher';
import { InstagramPublisher } from './InstagramPublisher';
import type { PlatformName, SocialPublisher } from './SocialPublisher';
import { XPublisher } from './XPublisher';

export type PublisherRegistry = Readonly<Record<PlatformName, SocialPublisher>>;

/** One publisher per platform. The worker looks up social_posts.platform here. */
export function createPublishers(options: HttpPublisherOptions): PublisherRegistry {
  return Object.freeze({
    instagram: new InstagramPublisher(options),
    x: new XPublisher(options),
  });
}
