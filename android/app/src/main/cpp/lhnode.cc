// The `node` executable for Android. libnode.so is Node.js itself; this only
// enters it. A separate process (instead of node inside the app's process)
// keeps a server crash from closing the app and lets child_process.fork()
// work, because process.execPath is a real Node binary.
//
// Native packages expect Node's functions to be visible to every library, as
// they are in a normal `node` executable. Android's linker offers them only
// the executable's own symbols and those of preloaded libraries, so this
// starts itself once more with Node.js preloaded.
#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

#include <string>

int main(int argc, char* argv[]) {
	using Start = int (*)(int, char*[]);
	// node::Start(int, char**)
	if (auto start = reinterpret_cast<Start>(dlsym(RTLD_DEFAULT, "_ZN4node5StartEiPPc"))) {
		// Only for this process, not for programs it starts.
		unsetenv("LD_PRELOAD");
		unsetenv("LH_NODE_PRELOADED");
		return start(argc, argv);
	}
	if (getenv("LH_NODE_PRELOADED")) {
		fputs("libnode.so could not be loaded\n", stderr);
		return 127;
	}
	char self[4096];
	ssize_t length = readlink("/proc/self/exe", self, sizeof(self) - 1);
	if (length <= 0) {
		perror("/proc/self/exe");
		return 127;
	}
	std::string path(self, static_cast<size_t>(length));
	std::string directory = path.substr(0, path.rfind('/') + 1);
	setenv("LD_PRELOAD", (directory + "libc++_shared.so:" + directory + "libnode.so").c_str(), 1);
	setenv("LH_NODE_PRELOADED", "1", 1);
	execv(path.c_str(), argv);
	perror(path.c_str());
	return 127;
}
