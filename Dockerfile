FROM node:20-alpine
RUN apk add --no-cache unzip tar gzip
WORKDIR /app
COPY package.json server.mjs ./
ENV PORT=8080
EXPOSE 8080
CMD ["npm", "start"]
