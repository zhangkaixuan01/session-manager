#pragma once
#include <xpc/xpc.h>

#ifdef SM_TEST_ID
#define HOST "com.las.session-manager.test." SM_TEST_ID
#else
#define HOST "com.las.session-manager.tauri"
#endif

#define SERVICE HOST ".trial-keychain"
#define MAX_PROFILE (64 * 1024)
enum { HELLO = 0, LOAD = 1, SAVE = 2, FORGET = 3 };
int sm_profile(int action, void *buffer, size_t *size);
