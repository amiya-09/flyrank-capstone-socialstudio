import { HttpSocialPublisher, type HttpPublisherOptions } from './HttpSocialPublisher';

/** Publishes to X (fake platform: POST /v1/x/posts). */
export class XPublisher extends HttpSocialPublisher {
  constructor(options: HttpPublisherOptions) {
    super('x', options);
  }
}
