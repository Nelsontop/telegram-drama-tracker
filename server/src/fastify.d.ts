declare module 'fastify' {
  interface FastifyRequest {
    admin?: { id: number; username: string; createdAt: string };
  }
}

export {};
