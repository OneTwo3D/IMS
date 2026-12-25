### Development dependency updates (security)

- Updated the development tools behind most of the open GitHub security alerts, mainly `shadcn` and the packages it pulls in, `cross-spawn`, `fast-uri` and `browserslist`. None of the flagged packages runs in the IMS server.
- `js-yaml`, which two tests load, is now declared as a development dependency. Before, it was only present because `shadcn` brought it along.
