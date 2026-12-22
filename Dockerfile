FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
COPY src ./src
RUN npm ci --ignore-scripts && npx tsc && npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY examples ./examples
# The image has no browser. Attach to a Chrome on the host, e.g.
#   docker run -i --rm --network host tagtrace-mcp --browser-url http://127.0.0.1:9222
ENTRYPOINT ["node", "dist/cli.js"]
CMD ["--plan", "examples/tracking-plan.json"]
