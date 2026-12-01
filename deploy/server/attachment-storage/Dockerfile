# syntax=docker/dockerfile:1
FROM --platform=$BUILDPLATFORM mcr.microsoft.com/dotnet/sdk:9.0-alpine AS build
ARG TARGETARCH
WORKDIR /src
# v1.0-beta.52, the source release of the pinned Lume sync image.
COPY --from=notesnook . .
COPY garage.patch /tmp/garage.patch
RUN apk add --no-cache patch && patch -p1 < /tmp/garage.patch
RUN dotnet publish Notesnook.API/Notesnook.API.csproj -c Release -a "$TARGETARCH" \
      --self-contained true -p:PublishSingleFile=true -p:JsonSerializerIsReflectionEnabledByDefault=true \
      -o /out

FROM mcr.microsoft.com/dotnet/runtime-deps:9.0-alpine
WORKDIR /app
RUN adduser -D -h /app dotnetuser && chown dotnetuser:dotnetuser /app
COPY --from=build /out/ ./
USER dotnetuser
ENTRYPOINT ["./Notesnook.API"]
