/** The error used to stop a result set when its caller closes it. */
export class ResultSetClosedError extends Error {
  constructor() {
    super("ResultSet has been closed");
  }
}
