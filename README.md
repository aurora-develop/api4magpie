# api4magpie

Magpie provider plugin for Duck2api and GPT2api / Aurora.

## Install

From this folder run:

    .\install.ps1

The script installs the plugin and signs in both providers. Magpie then exposes duck2api/gpt-5.4-mini and aurora/auto.

The first sign-in downloads the pinned release for the current platform from GitHub Releases, checks the archive and executable SHA-256 values in releases.json, starts each service on a loopback port, and keeps its generated API key inside Magpie's account store. The process is stopped with the plugin host.

## Manual install

    magpie plugin add .
    magpie plugin login duck2api 1
    magpie plugin login aurora 1
    magpie provider refresh duck2api
    magpie provider refresh aurora

连接已有 API signs in without downloading a binary. Enter a service base address such as http://127.0.0.1:8080/v1 and its key. Use - for a service with authentication disabled.

## Options

Duck2API has a 默认启用 Duck.ai 联网搜索 option. It adds web_search: true to chat completion requests when enabled.

## Pinned releases

The package pins Duck2api v2.1.7 and Aurora v2.7.2. The release metadata and SHA-256 values are kept in releases.json.
