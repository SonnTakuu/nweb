// 模拟器 SpringBoard 的共享内存名 /FBW<n>:com.apple.frontboard.syst（31 字符上限，所有模拟器同名）的检查 / 清理。
// 用法：cc -o /tmp/fbw fbw-shm.c && /tmp/fbw（列出）；/tmp/fbw unlink（删名字；已映射的进程不受影响）。见 ios/PHOTO-AI.md §7.2
#include <sys/mman.h>
#include <fcntl.h>
#include <stdio.h>
#include <unistd.h>
int main(int c,char**v){ int n=0; char name[64]; for(int i=0;i<200;i++){ snprintf(name,sizeof name,"/FBW%d:com.apple.frontboard.syst",i); int fd=shm_open(name,O_RDONLY); if(fd>=0){close(fd); if(c>1){shm_unlink(name);} printf("%s %s\n",c>1?"unlinked":"exists",name); n++;} } printf("%d\n",n); return 0; }
