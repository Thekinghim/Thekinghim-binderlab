/** Ett fel i en händelses innehåll (sparas i projection_error, visas i loggen). */
export class ProjectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectionError";
  }
}
