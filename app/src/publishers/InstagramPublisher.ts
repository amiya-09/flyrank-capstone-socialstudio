import { HttpSocialPublisher, type HttpPublisherOptions } from './HttpSocialPublisher';

/** Publishes to Instagram (fake platform: POST /v1/instagram/posts). */
export class InstagramPublisher extends HttpSocialPublisher {
  constructor(options: HttpPublisherOptions) {
    super('instagram', options);
  }
}
