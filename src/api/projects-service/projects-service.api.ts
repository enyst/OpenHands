/**
 * ProjectsService talks to the agent-server's Projects API (`/api/projects`)
 * through the typed `ProjectsClient` of `@openhands/typescript-client`.
 *
 * A project is a named group of conversations led by an optional coordinator
 * conversation. Membership is the conversation's ``project`` tag, which holds
 * the project's id in plain hex. The whole API answers 404 while the
 * `projects` experimental feature is off, and on servers without Projects.
 */
import { HttpClient } from "@openhands/typescript-client";
import {
  ProjectsClient,
  ServerClient,
  projectIdKey,
  type CreateProjectRequest,
  type NewProjectCoordinator,
  type Project as ClientProject,
  type ProjectArtifact,
  type ProjectAttention,
  type ProjectConversation,
  type ProjectConversationsResponse,
  type ProjectMemoryFile,
  type ProjectMemoryFileContent,
  type ProjectPullRequest,
  type UpdateProjectRequest,
} from "@openhands/typescript-client/clients";

import {
  getAgentServerClientOptions,
  getAgentServerHttpClientOptions,
} from "../agent-server-client-options";
import { artifactMediaType } from "#/utils/project-artifact-kind";

export { projectIdKey };

/**
 * A project as the server sends it. `archived_at` is set once the project is
 * archived: it takes no new work, and its conversations are read-only.
 * TODO: take these fields from the client's `Project` after an SDK release
 * with `archiveProject`.
 */
export type Project = ClientProject & {
  archived_at?: string | null;
  own_working_dir?: string | null;
};

export const isArchivedProject = (project: Pick<Project, "archived_at">) =>
  !!project.archived_at;
/**
 * Whether the server can archive this project and deletes its conversations
 * with it: such a server always sends `archived_at`, null while the project
 * is open. An older server sends no such field, and its Delete keeps the
 * conversations.
 */
const PROJECTS_ARCHIVE_CAPABILITY = "projects_archive_v1";

export const supportsProjectEndings = (project: Project) =>
  "archived_at" in project;
export type {
  ProjectArtifact,
  ProjectAttention,
  ProjectConversation,
  ProjectMemoryFile,
  ProjectMemoryFileContent,
  ProjectPullRequest,
};

/**
 * The client types the coordinator's `confirmation_policy` and
 * `security_analyzer` from the generated schema, whose kind-tagged unions
 * accept no value (`{ kind: "NeverConfirm" }` included). Canvas sends them as
 * plain records, as it does for every conversation start.
 */
export type CreateProjectInput = Omit<CreateProjectRequest, "coordinator"> & {
  coordinator?: Omit<
    NewProjectCoordinator,
    "confirmation_policy" | "security_analyzer" | "working_dir"
  > & {
    confirmation_policy?: Record<string, unknown>;
    security_analyzer?: Record<string, unknown>;
    /**
     * A folder the user picked. Unset, the server makes one for the project,
     * which archiving the project removes.
     * TODO: from the client's type after an SDK release with it.
     */
    working_dir?: string;
  };
};

const client = () => new ProjectsClient(getAgentServerClientOptions());

class ProjectsService {
  static async listProjects(): Promise<Project[]> {
    return client().listProjects();
  }

  static async getProject(projectId: string): Promise<Project> {
    return client().getProject(projectId);
  }

  static async createProject(input: CreateProjectInput): Promise<Project> {
    return client().createProject(input as CreateProjectRequest);
  }

  static async updateProject(
    projectId: string,
    input: UpdateProjectRequest,
  ): Promise<Project> {
    return client().updateProject(projectId, input);
  }

  /**
   * Whether the server makes a project's folder when none is picked, and
   * can archive projects (`projects_archive_v1`). An older server needs the
   * coordinator's `working_dir` and has no archive.
   */
  static async makesProjectFolders(): Promise<boolean> {
    const info = await new ServerClient(
      getAgentServerClientOptions(),
    ).getServerInfo();
    return info.capabilities?.includes(PROJECTS_ARCHIVE_CAPABILITY) === true;
  }

  /**
   * Delete a project with its files and memory.
   * `withConversations` sends the consent the server needs to delete the
   * conversations too: only when the user was told they go. Without it the
   * server refuses (422) and nothing is deleted.
   * TODO: use `ProjectsClient.deleteProject` after an SDK release that sends it.
   */
  static async deleteProject(
    projectId: string,
    { withConversations }: { withConversations: boolean },
  ): Promise<void> {
    const http = new HttpClient(getAgentServerHttpClientOptions());
    await http.delete(
      `/api/projects/${encodeURIComponent(projectIdKey(projectId))}`,
      withConversations ? { params: { with_conversations: true } } : undefined,
    );
  }

  /**
   * Archive a project: its conversations become read-only and their
   * workspaces go; its files and memory stay to read.
   * TODO: use `ProjectsClient.archiveProject` after an SDK release with it.
   */
  static async archiveProject(projectId: string): Promise<Project> {
    const http = new HttpClient(getAgentServerHttpClientOptions());
    const response = await http.post<Project>(
      `/api/projects/${encodeURIComponent(projectIdKey(projectId))}/archive`,
    );
    return response.data;
  }

  static async listConversations(
    projectId: string,
  ): Promise<ProjectConversationsResponse> {
    return client().listConversations(projectId);
  }

  /**
   * Resolve or reopen a member through the server's own routes, which also
   * clear the resolve note. Throws an HttpError with status 404 when the
   * conversation is not a member.
   */
  static async setConversationResolved(
    projectId: string,
    conversationId: string,
    resolved: boolean,
  ): Promise<void> {
    if (resolved) {
      await client().resolveConversation(projectId, conversationId);
    } else {
      await client().reopenConversation(projectId, conversationId);
    }
  }

  static async removeConversation(
    projectId: string,
    conversationId: string,
  ): Promise<void> {
    await client().removeConversation(projectId, conversationId);
  }

  static async listArtifacts(projectId: string): Promise<ProjectArtifact[]> {
    return client().listArtifacts(projectId);
  }

  static async uploadArtifact(
    projectId: string,
    file: File,
  ): Promise<ProjectArtifact> {
    return client().uploadArtifact(projectId, file);
  }

  /** A text file's contents, for the preview. */
  static async readArtifactText(
    projectId: string,
    name: string,
  ): Promise<string> {
    return client().readArtifactText(projectId, name);
  }

  /**
   * A file's bytes. The server always answers `application/octet-stream`, so
   * the blob is re-typed from the file name for previews and attachments.
   */
  static async downloadArtifact(
    projectId: string,
    name: string,
  ): Promise<Blob> {
    const blob = await client().downloadArtifact(projectId, name);
    return new Blob([blob], { type: artifactMediaType(name) });
  }

  static async deleteArtifact(projectId: string, name: string): Promise<void> {
    await client().deleteArtifact(projectId, name);
  }

  /** The project's memory files, `MEMORY.md` first. */
  static async listMemory(projectId: string): Promise<ProjectMemoryFile[]> {
    return client().listMemory(projectId);
  }

  static async readMemory(projectId: string, name: string): Promise<string> {
    const file = await client().readMemory(projectId, name);
    return file.content;
  }
}

export default ProjectsService;
