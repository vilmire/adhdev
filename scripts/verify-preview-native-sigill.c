#include <errno.h>
#include <signal.h>
#include <sys/reboot.h>
#include <sys/wait.h>
#include <unistd.h>

static int execute(const char *path, int *status) {
    pid_t child = fork();
    if (child < 0) return 0;
    if (child == 0) {
        char *const args[] = {(char *)path, NULL};
        execv(path, args);
        _exit(127);
    }
    pid_t result;
    do {
        result = waitpid(child, status, 0);
    } while (result < 0 && errno == EINTR);
    return result == child;
}

int main(int argc, char **argv) {
    (void)argv;
    if (argc == 2) return reboot(RB_POWER_OFF) != 0;
    int status;
    if (!execute("/control", &status) || !WIFEXITED(status) || WEXITSTATUS(status) != 0) return 1;
    if (!execute("/avx512", &status) || !WIFSIGNALED(status) || WTERMSIG(status) != SIGILL) return 1;
    return 0;
}
