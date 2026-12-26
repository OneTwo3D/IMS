### Test databases of a killed test run are always removed (tests)

The cleanup script of the throwaway test databases could look at the database process in the moment between "pid file removed" and "process ended", and then left the directory behind. It now waits up to ten seconds for the process to end. Nothing in the app changes.

Docs: none — only the test tooling changes, no app behaviour
