#include "bridge.h"
#include <string.h>

// This runs on a blocking worker. Validate the bundled service before sending
// a profile. Never retry an interrupted write or fall back to another service.
static int exchange(xpc_connection_t peer, int action, void *buffer, size_t *size) {
    xpc_object_t request = xpc_dictionary_create_empty();
    xpc_dictionary_set_int64(request, "op", action);
    if (action == SAVE) xpc_dictionary_set_data(request, "profile", buffer, *size);
    xpc_object_t reply = xpc_connection_send_message_with_reply_sync(peer, request);
    xpc_release(request);
    int status = -1;
    if (xpc_get_type(reply) == XPC_TYPE_DICTIONARY &&
        xpc_dictionary_get_value(reply, "status")) {
        status = (int)xpc_dictionary_get_int64(reply, "status");
        if (action == LOAD && status == 0) {
            size_t length = 0;
            const void *bytes = xpc_dictionary_get_data(reply, "profile", &length);
            if (bytes && length && length <= *size) {
                memcpy(buffer, bytes, length);
                *size = length;
            } else status = -1;
        }
    }
    xpc_release(reply);
    return status;
}

int sm_profile(int action, void *buffer, size_t *size) {
    if (!__builtin_available(macOS 12.0, *)) return -1;
    xpc_connection_t peer = xpc_connection_create(SERVICE, NULL);
    int status = xpc_connection_set_peer_code_signing_requirement(peer, "cdhash H\"" SM_SERVICE_HASH "\"");
    xpc_connection_set_event_handler(peer, ^(xpc_object_t event) {
        if (event == XPC_ERROR_CONNECTION_INTERRUPTED) xpc_connection_cancel(peer);
    });
    if (status) xpc_connection_cancel(peer);
    xpc_connection_activate(peer);
    if (!status && action == SAVE) status = exchange(peer, HELLO, NULL, NULL);
    if (!status) status = exchange(peer, action, buffer, size);
    xpc_connection_cancel(peer);
    xpc_release(peer);
    return status;
}
