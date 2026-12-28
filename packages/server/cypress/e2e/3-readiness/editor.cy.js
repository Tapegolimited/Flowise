/* global cy, describe, it, beforeEach */
const base = 'http://127.0.0.1:3000'
describe('Isolated editor readiness without a provisioned account', () => {
    beforeEach(() => {
        cy.intercept({ url: /^https?:\/\/(?!127\.0\.0\.1:3000\/)/ }, { statusCode: 403 })
    })
    it('initializes the API and returns the client HTML', () => {
        cy.request(base + '/api/v1/ping')
            .its('body')
            .should('eq', 'pong')
        cy.request(base + '/')
            .its('body')
            .should('include', '/assets/')
    })
    it('requires an operator identity at the direct management API', () => {
        for (const route of ['chatflows', 'tools', 'variables', 'credentials']) {
            cy.request({ url: base + '/api/v1/' + route, failOnStatusCode: false })
                .its('status')
                .should('eq', 401)
        }
    })
    it('renders the sign-in form without submitting credentials', () => {
        cy.visit(base + '/signin')
        cy.contains('h1', 'Sign In').should('be.visible')
        cy.get('input[type=password]').should('be.visible')
    })
    it('cannot render operator variables from an anonymous editor', () => {
        cy.visit(base + '/variables')
        cy.location('pathname', { timeout: 15000 }).should('match', /^\/(organization-setup|signin)$/)
        cy.get('h1')
            .should('be.visible')
            .invoke('text')
            .should('match', /Setup Account|Sign In/)
        cy.get('#btn_createVariable').should('not.exist')
    })
})
